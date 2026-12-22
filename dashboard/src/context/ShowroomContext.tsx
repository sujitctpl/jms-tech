import React, { createContext, useContext, useState, useEffect, useMemo, useCallback } from 'react';
import {
  VisitorRecord,
  AttendanceRecord,
  Employee,
  StoreHoursConfig,
  ShowroomSettings,
  DateFilterOption,
  VisitPurpose,
  TaggingStatus,
  HourlyFootfall,
  DurationDistribution,
  PurposeDistribution,
  WaitingTimeConfig,
  VisitorTaggingConfig,
  VisitPurposeOption,
  VisitOutcome,
  ConversionStats,
  SalespersonConversion,
} from '../types';
import { DEFAULT_TAGGING_CONFIG, normalizeStoreProfiles, isSalesPurpose, isBookingPurpose } from '../data/taggingPresets';
import {
  INITIAL_EMPLOYEES,
  INITIAL_ATTENDANCE,
  INITIAL_STORE_HOURS,
  INITIAL_SHOWROOM_SETTINGS,
  PURPOSE_COLORS,
} from '../data/seedData';
import { cameraService, DepartmentModel } from '../services/cameraService';
import { FASTAPI_BASE_URL } from '../config/env';
import { downloadCsv } from '../utils/csv';
import { exportVisitorsExcel } from '../utils/visitorExcel';

interface ShowroomContextType {
  // Visitors
  visitors: VisitorRecord[];
  /** staffNotes / outcome / customer fields: undefined keeps the stored value; '' / null clears it. */
  tagVisitor: (
    visitorId: string,
    purpose: VisitPurpose,
    salesperson: string,
    staffNotes?: string,
    outcome?: VisitOutcome | null,
    customer?: { name?: string; phone?: string },
  ) => Promise<{ ok: boolean; error?: string }>;
  addNewVisitor: (record: Partial<VisitorRecord>) => void;
  checkoutVisitor: (visitorId: string) => void;
  undoVisitorExit: (visitorId: string) => Promise<boolean>;
  confirmVisitorExit: (visitorId: string) => Promise<boolean>;
  mergeVisitors: (visitorId: string, mergeWithId: string) => Promise<{ ok: boolean; error?: string }>;
  refreshVisitors: () => Promise<void>;
  /** Widen the fetched visitor history so it starts no later than this IST date (YYYY-MM-DD). */
  ensureVisitorHistoryFrom: (dateStr?: string | null) => void;
  clearAllVisitors: () => Promise<void>;
  clearVisitorsForDay: (date: string) => Promise<number | null>;
  deleteVisitor: (visitorId: string) => Promise<boolean>;
  markVisitorAsEmployee: (visitorId: string, employeeId: string) => Promise<{ ok: boolean; error?: string }>;

  // Employees & Attendance
  employees: Employee[];
  attendance: AttendanceRecord[];
  /** Fetch attendance records for a specific date (YYYY-MM-DD) or inclusive date range. */
  fetchAttendanceForRange: (params: {
    date?: string;
    startDate?: string;
    endDate?: string;
  }) => Promise<AttendanceRecord[]>;
  addEmployee: (employee: Employee, attendance?: AttendanceRecord) => void;
  updateEmployee: (
    employeeId: string,
    updates: {
      name?: string;
      department?: string;
      role?: string;
      isActive?: boolean;
    }
  ) => Promise<{ ok: boolean; error?: string }>;
  addEmployeePhotos: (employeeId: string, additionalPhotosCount: number, newAvatarUrl?: string) => void;
  refreshEmployees: () => Promise<void>;
  markAttendance: (recordId: string, status: AttendanceRecord['status'], checkInTime?: string, checkOutTime?: string) => Promise<{ ok: boolean; error?: string }>;
  /** checkInIso: owner-entered real entry time (CONFIRM only); omitted -> first sighting time. */
  reviewEntry: (
    recordId: string,
    action: 'CONFIRM' | 'REJECT',
    checkInIso?: string | null
  ) => Promise<{ ok: boolean; error?: string }>;
  quickCheckInEmployee: (employeeId: string) => void;
  quickCheckOutEmployee: (employeeId: string) => void;

  // Store Hours & Settings
  storeHours: StoreHoursConfig;
  updateStoreHours: (hours: Partial<StoreHoursConfig>) => void;
  isStoreCurrentlyOpen: boolean;
  showroomSettings: ShowroomSettings;
  updateShowroomSettings: (settings: Partial<ShowroomSettings>) => void;
  waitingConfig: WaitingTimeConfig;
  updateWaitingConfig: (config: Partial<WaitingTimeConfig>) => void;
  taggingConfig: VisitorTaggingConfig;
  /** Saves to the backend first; the local copy changes only if that succeeds. */
  updateTaggingConfig: (config: Partial<VisitorTaggingConfig>) => Promise<{ ok: boolean; error?: string }>;
  activePurposes: VisitPurposeOption[];
  purposeColorMap: Record<string, string>;

  // Computed Metrics (live today metrics; use getMetricsForPeriod for period-filtered views)
  metrics: ShowroomMetrics;
  getMetricsForPeriod: (
    period: DateFilterOption,
    customRange?: { start: string; end: string }
  ) => ShowroomMetrics;

  // Section Tracking
  sectionCounts: { sales: number; accounts: number; [key: string]: number };
  sectionOccupancy: { sales: number; accounts: number; [key: string]: number };
  staffDepartmentDwell: Record<string, {
    name: string;
    department_id: string;
    department_name: string;
    dwell_seconds: number;
    dwell_formatted: string;
    is_active?: boolean;
    total_seconds?: number;
    total_formatted?: string;
    visits?: number;
  }>;
  departments: DepartmentModel[];
  refreshDepartments: () => Promise<void>;
  lastSyncedFootfall: number | null;

  // Simulation & Real-time
  isLiveSimulationActive: boolean;
  toggleLiveSimulation: () => void;
  lastSimulatedEvent: string | null;

  // CSV Export
  exportVisitorsCSV: (
    period?: DateFilterOption,
    customRange?: { start: string; end: string },
  ) => Promise<{ totalVisitors: number; savedImages: number; failedImages: number }>;
  exportAttendanceCSV: (rows?: AttendanceRecord[], periodLabel?: string) => void;
}

export interface ShowroomMetrics {
  virtualLineCrossings: number;
  totalVisitors: number;
  comparisonYesterdayPct: number;
  yesterdayVisitors: number;
  employeesTotal: number;
  employeesPresent: number;
  employeesAbsent: number;
  employeesOnDuty: number;
  employeesLate: number;
  employeesOnLeave: number;
  busiestHour: string;
  busiestHourCount: number;
  morningTraffic: number;
  afternoonTraffic: number;
  eveningTraffic: number;
  avgDurationMinutes: number;
  medianDurationMinutes: number;
  shortestDurationMinutes: number;
  longestDurationMinutes: number;
  untaggedCount: number;
  taggedCount: number;
  conversion: ConversionStats;
  salespersonConversion: SalespersonConversion[];
  hourlyChartData: HourlyFootfall[];
  last7HourlyAvg: number[];
  last7ActiveDays: number;
  durationDistribution: DurationDistribution[];
  purposeDistribution: PurposeDistribution[];
  sectionCounts: { sales: number; accounts: number; [key: string]: number };
  sectionOccupancy: { sales: number; accounts: number; [key: string]: number };
  unattendedWaitingCount: number;
  waitingBreachCount: number;
  activeBreachCount: number;
  breachVisitors: VisitorRecord[];
  avgWaitingSeconds: number;
  avgWaitingFormatted: string;
  longestWaitingSeconds: number;
  slaCompliancePct: number;
  currentlyWaitingVisitors: VisitorRecord[];
}

const ShowroomContext = createContext<ShowroomContextType | undefined>(undefined);

/** Saves operating hours on the backend, which uses them as every employee's shift. */
const pushShowroomHours = (openingTime: string, closingTime: string) => {
  fetch(`${FASTAPI_BASE_URL}/api/v1/showroom/hours`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ opening_time: `${openingTime}:00`, closing_time: `${closingTime}:00` }),
  }).catch((err) => console.warn('Backend showroom hours save failed:', err));
};

/**
 * Polls `fn` while the tab is visible and refreshes on tab focus.
 * If `fn` returns `false` (e.g. backend unreachable), backs off exponentially up to 60s
 * to avoid flooding the network/console with failed requests.
 */
const startVisibilityInterval = (
  fn: () => Promise<boolean | void> | boolean | void,
  intervalMs: number,
): (() => void) => {
  let stopped = false;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let currentDelay = intervalMs;
  const maxDelay = Math.max(intervalMs, 60000);

  const scheduleNext = (delay: number) => {
    if (stopped) return;
    if (timerId) clearTimeout(timerId);
    timerId = setTimeout(runTick, delay);
  };

  const runTick = async () => {
    if (stopped) return;
    if (typeof document !== 'undefined' && document.hidden) {
      scheduleNext(currentDelay);
      return;
    }
    try {
      const ok = await fn();
      currentDelay = ok === false ? Math.min(currentDelay * 2, maxDelay) : intervalMs;
    } catch {
      currentDelay = Math.min(currentDelay * 2, maxDelay);
    }
    scheduleNext(currentDelay);
  };

  const onVisibilityChange = () => {
    if (!stopped && !document.hidden) {
      currentDelay = intervalMs;
      runTick();
    }
  };

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  scheduleNext(intervalMs);

  return () => {
    stopped = true;
    if (timerId) clearTimeout(timerId);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
};

export const ShowroomProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [visitors, setVisitors] = useState<VisitorRecord[]>(() => {
    // Purge legacy mock seed data so visitor list is populated strictly by real detections
    const saved = localStorage.getItem('capermint_visitors') || localStorage.getItem('jms_visitors');
    if (!saved) return [];
    try {
      const parsed: VisitorRecord[] = JSON.parse(saved);
      const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
      // Auto-purge any stale records from previous days, stock Unsplash photos, or mock test IDs
      const hasStaleOrMock = parsed.some(
        (v) =>
          (v.avatarUrl && v.avatarUrl.includes('unsplash.com')) ||
          (v.date && v.date !== todayStr) ||
          v.id.startsWith('vis-10') ||
          v.id.startsWith('vis-11') 
      );
      if (hasStaleOrMock) {
        localStorage.removeItem('capermint_visitors');
        localStorage.removeItem('jms_visitors');
        return [];
      }
      return parsed;
    } catch {
      return [];
    }
  });

  const [employees, setEmployees] = useState<Employee[]>(() => {
    const saved = localStorage.getItem('capermint_employees') || localStorage.getItem('jms_employees');
    if (!saved) return INITIAL_EMPLOYEES;
    try {
      const parsed: Employee[] = JSON.parse(saved);
      // Strictly purge hardcoded legacy mock employee records (emp-1 through emp-8)
      return parsed.filter((e) => !/^emp-[1-8]$/i.test(e.id));
    } catch {
      return INITIAL_EMPLOYEES;
    }
  });

  const [attendance, setAttendance] = useState<AttendanceRecord[]>(() => {
    const saved = localStorage.getItem('capermint_attendance') || localStorage.getItem('jms_attendance');
    if (!saved) return INITIAL_ATTENDANCE;
    try {
      const parsed: AttendanceRecord[] = JSON.parse(saved);
      // Strictly purge hardcoded legacy mock attendance (emp-1 through emp-8)
      return parsed.filter((a) => !/^emp-[1-8]$/i.test(a.employeeId));
    } catch {
      return INITIAL_ATTENDANCE;
    }
  });

  const istDateStr = useCallback((offsetDays = 0) => {
    const d = new Date();
    if (offsetDays !== 0) d.setDate(d.getDate() + offsetDays);
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
  }, []);

  const attendanceLookupRef = React.useRef<Map<string, AttendanceRecord>>(new Map());
  const attendanceMutationSeqRef = React.useRef(0);
  const pendingPunchCountRef = React.useRef(0);

  const mapBackendAttendanceRecord = useCallback((r: any, idx: number): AttendanceRecord => {
    const fallbackDate = istDateStr(0);
    // Employee has checked out if last_check_out exists (and is not identical to first_check_in)
    const hasSegmentCheckout = Array.isArray(r.segments) && r.segments.some((s: any) => Boolean(s.check_out));
    const isSameAsCheckIn = r.first_check_in && r.last_check_out && !hasSegmentCheckout &&
      Math.abs(new Date(r.last_check_out).getTime() - new Date(r.first_check_in).getTime()) < 1000;
    const hasCheckedOut = Boolean(r.last_check_out && !isSameAsCheckIn);

    const resolveImg = (u?: string | null) =>
      u ? (u.startsWith('http') || u.startsWith('data:') ? u : `${FASTAPI_BASE_URL}${u}`) : null;

    return {
      id: `att-${r.employee_id}-${r.date || fallbackDate}-${idx}`,
      employeeId: r.employee_id,
      employeeName: r.name,
      role: r.designation,
      department: r.department,
      avatarUrl: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=120&auto=format&fit=crop&q=80',
      date: r.date || fallbackDate,
      checkInTime: r.first_check_in
        ? new Date(r.first_check_in).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true })
        : null,
      checkOutTime: hasCheckedOut
        ? new Date(r.last_check_out).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true })
        : null,
      checkInImageUrl: resolveImg(r.check_in_image_url),
      checkOutImageUrl: hasCheckedOut ? resolveImg(r.check_out_image_url) : null,
      firstSeenTime: r.first_seen_at
        ? new Date(r.first_seen_at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true })
        : null,
      firstSeenImageUrl: resolveImg(r.first_seen_image_url),
      firstSeenAt: r.first_seen_at || null,
      seenBeforeCheckIn: Boolean(
        r.first_seen_at && r.first_check_in &&
        new Date(r.first_check_in).getTime() - new Date(r.first_seen_at).getTime() > 60_000
      ),
      segments: Array.isArray(r.segments)
        ? r.segments.map((s: any) => ({
            checkIn: s.check_in
              ? new Date(s.check_in).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true })
              : null,
            checkOut: s.check_out
              ? new Date(s.check_out).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true })
              : null,
            checkInImageUrl: resolveImg(s.check_in_image_url),
            checkOutImageUrl: resolveImg(s.check_out_image_url),
          }))
        : [],
      status:
        r.status === 'PRESENT'
          ? 'Present'
          : r.status === 'LATE'
          ? 'Late'
          : r.status === 'HALF_DAY'
          ? 'Present'
          : r.status === 'ON_LEAVE'
          ? 'On Leave'
          : r.status === 'ENTRY_NOT_CAPTURED'
          ? 'Entry Not Captured'
          : 'Absent',
      lateMinutes: r.late_minutes ?? 0,
      workHours: r.total_work_hours || 0,
      method: r.entry_review === 'CONFIRMED' ? 'Owner-confirmed sighting' : r.status === 'ENTRY_NOT_CAPTURED' ? 'CCTV sighting (no entry)' : 'CCTV AI Check-in',
    };
  }, [istDateStr]);

  const fetchAttendanceForRange = useCallback(async (params: {
    date?: string;
    startDate?: string;
    endDate?: string;
  }): Promise<AttendanceRecord[]> => {
    try {
      const qs = new URLSearchParams();
      if (params.date) qs.set('attendance_date', params.date);
      if (params.startDate) qs.set('start_date', params.startDate);
      if (params.endDate) qs.set('end_date', params.endDate);
      const query = qs.toString();
      const res = await fetch(`${FASTAPI_BASE_URL}/api/v1/attendance/daily${query ? `?${query}` : ''}`);
      if (!res.ok) return [];
      const data = await res.json();
      if (!data.records || !Array.isArray(data.records)) return [];
      const mapped: AttendanceRecord[] = data.records.map(mapBackendAttendanceRecord);
      mapped.forEach((rec) => attendanceLookupRef.current.set(rec.id, rec));
      return mapped;
    } catch (err) {
      console.warn('Backend attendance fetch failed:', err);
      return [];
    }
  }, [mapBackendAttendanceRecord]);

  // Synchronize registered employees & attendance from FastAPI backend
  useEffect(() => {
    let isMounted = true;
    const fetchBackendEmployees = async () => {
      try {
        const res = await fetch(`${FASTAPI_BASE_URL}/api/v1/employees`);
        if (res.ok) {
          const data = await res.json();
          if (isMounted && Array.isArray(data)) {
            const mapped: Employee[] = data.map((d: any) => {
              const photo = d.photo_url
                ? (d.photo_url.startsWith('http') || d.photo_url.startsWith('data:') ? d.photo_url : `${FASTAPI_BASE_URL}${d.photo_url}`)
                : 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=120&auto=format&fit=crop&q=80';
              return {
                id: d.employee_id,
                name: d.name,
                role: d.designation || 'Staff',
                department: d.department || 'Sales',
                phone: '+91 98450 12345',
                email: `${d.employee_id.toLowerCase().replace(/[^a-z0-9]/g, '')}@capermintdealership.com`,
                avatarUrl: photo,
                facePhotosCount: d.face_photos_count ?? (d.has_face_registered ? 1 : 0),
              };
            });
            setEmployees(mapped);
          }
        }
      } catch (err) {
        console.warn('Backend employees not reachable:', err);
      }
    };

    const fetchBackendAttendance = async (): Promise<boolean> => {
      if (pendingPunchCountRef.current > 0) return true;
      const seqBefore = attendanceMutationSeqRef.current;
      try {
        const res = await fetch(`${FASTAPI_BASE_URL}/api/v1/attendance/daily?attendance_date=${encodeURIComponent(istDateStr(0))}`);
        if (!res.ok) return false;
        const data = await res.json();
        if (
          isMounted &&
          seqBefore === attendanceMutationSeqRef.current &&
          pendingPunchCountRef.current === 0 &&
          data.records &&
          Array.isArray(data.records)
        ) {
          const mapped: AttendanceRecord[] = data.records.map(mapBackendAttendanceRecord);
          setAttendance(mapped);
        }
        return true;
      } catch (err) {
        console.warn('Backend daily attendance not reachable:', err);
        return false;
      }
    };

    fetchBackendEmployees();
    fetchBackendAttendance();
    const stopPolling = startVisibilityInterval(fetchBackendAttendance, 5000);

    return () => {
      isMounted = false;
      stopPolling();
    };
  }, []);

  const [storeHours, setStoreHours] = useState<StoreHoursConfig>(() => {
    const saved = localStorage.getItem('capermint_store_hours') || localStorage.getItem('jms_store_hours');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (parsed.actualFirstEntryToday === '09:34 AM') parsed.actualFirstEntryToday = null;
        if (parsed.actualLastExitToday === '02:28 PM') parsed.actualLastExitToday = null;
        return parsed;
      } catch {}
    }
    return INITIAL_STORE_HOURS;
  });

  const [showroomSettings, setShowroomSettings] = useState<ShowroomSettings>(() => {
    const saved = localStorage.getItem('capermint_settings') || localStorage.getItem('jms_settings');
    return saved ? JSON.parse(saved) : INITIAL_SHOWROOM_SETTINGS;
  });

  const [isLiveSimulationActive, setIsLiveSimulationActive] = useState<boolean>(false);
  const [lastSimulatedEvent, setLastSimulatedEvent] = useState<string | null>(null);

  // Sync state to LocalStorage safely (stripping oversized base64 to avoid browser QuotaExceededError)
  useEffect(() => {
    try {
      // Only today's rows: the loader discards other days anyway, and history is refetched.
      const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
      localStorage.setItem('capermint_visitors', JSON.stringify(visitors.filter((v) => !v.date || v.date === todayStr)));
    } catch (e) {
      console.warn('LocalStorage save failed for visitors:', e);
    }
  }, [visitors]);

  useEffect(() => {
    try {
      const lightweightAttendance = attendance.map((a) => ({
        ...a,
        avatarUrl: a.avatarUrl && a.avatarUrl.startsWith('data:') && a.avatarUrl.length > 20000
          ? 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=120&auto=format&fit=crop&q=80'
          : a.avatarUrl,
      }));
      localStorage.setItem('capermint_attendance', JSON.stringify(lightweightAttendance));
    } catch (e) {
      console.warn('LocalStorage save failed for attendance:', e);
    }
  }, [attendance]);

  useEffect(() => {
    try {
      const lightweightEmployees = employees.map((e) => ({
        ...e,
        photoUrls: undefined,
        avatarUrl: e.avatarUrl && e.avatarUrl.startsWith('data:') && e.avatarUrl.length > 20000
          ? 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=120&auto=format&fit=crop&q=80'
          : e.avatarUrl,
      }));
      localStorage.setItem('capermint_employees', JSON.stringify(lightweightEmployees));
    } catch (e) {
      console.warn('LocalStorage save failed for employees:', e);
    }
  }, [employees]);

  // Operating hours live on the backend (they drive employee lateness). Adopt the backend's value
  // on load; if the backend was never set, push the hours saved in this browser.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${FASTAPI_BASE_URL}/api/v1/showroom/hours`);
        if (!res.ok || cancelled) return;
        const h = await res.json();
        if (h.configured) {
          const opening = String(h.opening_time).slice(0, 5);
          const closing = String(h.closing_time).slice(0, 5);
          setStoreHours((prev) =>
            prev.openingTime === opening && prev.closingTime === closing
              ? prev
              : { ...prev, openingTime: opening, closingTime: closing }
          );
        } else {
          pushShowroomHours(storeHours.openingTime, storeHours.closingTime);
        }
      } catch (err) {
        console.warn('Backend showroom hours not reachable:', err);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem('capermint_store_hours', JSON.stringify(storeHours));
    } catch (e) {
      console.warn('LocalStorage save failed for store hours:', e);
    }
  }, [storeHours]);

  // Synchronize actual first entry and last exit based on genuine visitor entries for today
  useEffect(() => {
    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const todayVis = visitors.filter((v) => !v.date || v.date === todayStr);
    if (todayVis.length === 0) {
      setStoreHours((prev) => {
        if (prev.actualFirstEntryToday || prev.actualLastExitToday) {
          return { ...prev, actualFirstEntryToday: null, actualLastExitToday: null };
        }
        return prev;
      });
    } else {
      const sortedByTime = [...todayVis].filter((v) => v.firstSeenTime);
      const firstEntry = sortedByTime.length > 0 ? sortedByTime[sortedByTime.length - 1].firstSeenTime : null;
      const exited = todayVis.filter((v) => v.exitTime);
      const lastExit = exited.length > 0 ? exited[0].exitTime : null;
      setStoreHours((prev) => {
        if (prev.actualFirstEntryToday !== firstEntry || prev.actualLastExitToday !== lastExit) {
          return { ...prev, actualFirstEntryToday: firstEntry, actualLastExitToday: lastExit };
        }
        return prev;
      });
    }
  }, [visitors]);

  useEffect(() => {
    try {
      localStorage.setItem('capermint_settings', JSON.stringify(showroomSettings));
    } catch (e) {
      console.warn('LocalStorage save failed for settings:', e);
    }
  }, [showroomSettings]);

  // Synchronize dynamic waiting & camera settings from camera_config.json
  useEffect(() => {
    let isMounted = true;
    const fetchCameraConfig = async () => {
      try {
        const cfg = await cameraService.getCameraConfig();
        if (isMounted && cfg) {
          const cutoffMin = (cfg as any).waiting_cutoff_seconds
            ? Math.round((cfg as any).waiting_cutoff_seconds / 60)
            : 15;
          setShowroomSettings((prev) => ({
            ...prev,
            waitingConfig: {
              ...(prev.waitingConfig || {
                warningThresholdMinutes: 5,
                staffProximityMeters: 2.2,
                soundAlertEnabled: true,
                excludeDepartmentZones: true,
              }),
              slaCutoffMinutes: cutoffMin,
            },
          }));
        }
      } catch (err) {
        console.warn('Failed to sync camera config to ShowroomContext', err);
      }
    };
    fetchCameraConfig();
  }, []);

  // Determine if store is currently open based on local IST time and open days
  const isStoreCurrentlyOpen = useMemo(() => {
    const now = new Date();
    const openDays = Array.isArray(storeHours.openDays)
      ? storeHours.openDays
      : storeHours.isOpenSunday !== false
        ? [0, 1, 2, 3, 4, 5, 6]
        : [1, 2, 3, 4, 5, 6];
    if (!openDays.includes(now.getDay())) return false;

    const currentHours = now.getHours();
    const currentMinutes = now.getMinutes();
    const currentTimeInMinutes = currentHours * 60 + currentMinutes;

    const [openH, openM] = storeHours.openingTime.split(':').map(Number);
    const [closeH, closeM] = storeHours.closingTime.split(':').map(Number);

    const openTimeInMinutes = openH * 60 + openM;
    const closeTimeInMinutes = closeH * 60 + closeM;

    return currentTimeInMinutes >= openTimeInMinutes && currentTimeInMinutes < closeTimeInMinutes;
  }, [storeHours.openingTime, storeHours.closingTime, storeHours.openDays, storeHours.isOpenSunday]);

  // Tag visitor
  const tagVisitor = async (
    visitorId: string,
    purpose: VisitPurpose,
    salesperson: string,
    staffNotes?: string,
    outcome?: VisitOutcome | null,
    customer?: { name?: string; phone?: string },
  ): Promise<{ ok: boolean; error?: string }> => {
    const target = visitors.find((v) => v.id === visitorId || v.visitorId === visitorId);
    const pidToTag = target?.visitorId || target?.id || visitorId;
    const isTarget = (v: VisitorRecord) => v.id === visitorId || v.visitorId === visitorId;

    // Optimistic update, rolled back below if the backend rejects the tag
    setVisitors((prev) =>
      prev.map((v) =>
        isTarget(v)
          ? {
              ...v,
              visitPurpose: purpose,
              ...(outcome !== undefined ? { visitOutcome: outcome } : {}),
              assignedSalesperson: salesperson || v.assignedSalesperson,
              staffNotes: staffNotes !== undefined ? staffNotes.trim() || null : v.staffNotes,
              customerName: customer?.name !== undefined ? customer.name.trim() || null : v.customerName,
              customerPhone: customer?.phone !== undefined ? customer.phone.trim() || null : v.customerPhone,
              taggingStatus: 'Tagged' as TaggingStatus,
            }
          : v
      )
    );
    // Sync with backend API using canonical visitor ID
    const result = await cameraService.tagVisitor(pidToTag, purpose, salesperson, staffNotes, outcome, customer);
    if (!result.ok) {
      console.warn('Failed to persist visitor tag to server:', result.error);
      if (target) {
        setVisitors((prev) =>
          prev.map((v) =>
            isTarget(v)
              ? {
                  ...v,
                  visitPurpose: target.visitPurpose,
                  visitOutcome: target.visitOutcome,
                  assignedSalesperson: target.assignedSalesperson,
                  staffNotes: target.staffNotes,
                  customerName: target.customerName,
                  customerPhone: target.customerPhone,
                  taggingStatus: target.taggingStatus,
                }
              : v
          )
        );
      }
      return { ok: false, error: result.error };
    }
    return { ok: true };
  };

  // Synchronize visitors from backend (including AI detected face photos) in two date partitions:
  // today (polled every 2.5 s) and history [visitorHistoryFrom, yesterday] (polled every 60 s).
  // Both requests are date-bounded, so the backend returns every visitor in range rather than
  // only the newest 200, which made Yesterday / 7-day / custom-range views silently incomplete.
  const isTodayPartition = (v: VisitorRecord, todayStr: string) => !v.date || v.date >= todayStr;

  // Default history covers Last 30 Days (today-29) and the 7-day hourly average (today-7).
  const [visitorHistoryFrom, setVisitorHistoryFrom] = useState<string>(() => istDateStr(-30));
  const ensureVisitorHistoryFrom = useCallback((dateStr?: string | null) => {
    if (!dateStr) return;
    setVisitorHistoryFrom((prev) => (dateStr < prev ? dateStr : prev));
  }, []);

  // Read through a ref: mapBackendVisitor runs inside polling closures that would
  // otherwise keep the cutoff from the first render.
  const slaCutoffSecRef = React.useRef(900);
  slaCutoffSecRef.current = (showroomSettings.waitingConfig?.slaCutoffMinutes ?? 15) * 60;

  const mapBackendVisitor = (v: any): VisitorRecord => ({
          id: v.id,
          visitorId: v.visitorId,
          avatarUrl: v.avatarUrl
            ? (v.avatarUrl.startsWith('http') ? v.avatarUrl : `${FASTAPI_BASE_URL}${v.avatarUrl}`)
            : undefined,
          exitAvatarUrl: v.exitAvatarUrl
            ? (v.exitAvatarUrl.startsWith('http') ? v.exitAvatarUrl : `${FASTAPI_BASE_URL}${v.exitAvatarUrl}`)
            : undefined,
          firstSeenTime: v.firstSeenTime,
          lastSeenTime: v.lastSeenTime,
          exitTime: v.exitTime,
          visitPurpose: v.visitPurpose || null,
          visitOutcome: (v.visitOutcome as VisitOutcome) || null,
          assignedSalesperson: v.assignedSalesperson || null,
          durationMinutes: v.durationMinutes || 1,
          notes: v.notes || '',
          staffNotes: v.staffNotes || null,
          customerName: v.customerName || null,
          customerPhone: v.customerPhone || null,
          taggingStatus: (v.taggingStatus as 'Tagged' | 'Untagged') || (v.visitPurpose ? 'Tagged' : 'Untagged'),
          date: v.date,
          genderEstimated: v.genderEstimated || 'Male',
          ageGroupEstimated: v.ageGroupEstimated || '26-35',
          zoneEntered: v.zoneEntered || 'Main Showroom',
          confidenceScore: v.confidenceScore ?? undefined,
          cameraSource: v.cameraSource || 'Entrance Camera',
          zoneDwell: v.zoneDwell || { [v.zoneEntered || 'Main Showroom']: `${v.durationMinutes || 1} mins` },
          waitingSeconds: v.waitingSeconds || 0,
          isWaiting: Boolean(v.isWaiting && !v.exitTime && !v.assignedSalesperson),
          waitingBreach: Boolean((v.waitingBreach || (v.waitingSeconds && v.waitingSeconds >= slaCutoffSecRef.current)) && !v.exitTime && !v.assignedSalesperson),
          waitingFormatted: v.waitingFormatted || (v.waitingSeconds ? `${Math.floor(v.waitingSeconds / 60)}m ${v.waitingSeconds % 60}s` : '0s'),
          visitLog: Array.isArray(v.visitLog)
            ? v.visitLog.map((seg: any) => {
                const abs = (u?: string | null) => (u ? (u.startsWith('http') ? u : `${FASTAPI_BASE_URL}${u}`) : null);
                return { ...seg, entryImage: abs(seg.entryImage), exitImage: abs(seg.exitImage) };
              })
            : [],
          latestEntryAt: v.latestEntryAt || null,
  });

  const refreshVisitors = async () => {
    try {
      const todayStr = istDateStr(0);
      const data = await cameraService.listVisitors(undefined, undefined, { from: todayStr });
      if (data && Array.isArray(data.visitors)) {
        const mapped = data.visitors.map(mapBackendVisitor);
        // Replace only today's partition; history rows come from refreshVisitorHistory
        setVisitors((prev) => [...mapped, ...prev.filter((v) => !isTodayPartition(v, todayStr))]);
      }
    } catch (_) {}
  };

  const refreshVisitorHistory = async (fromStr: string) => {
    try {
      const todayStr = istDateStr(0);
      const yesterdayStr = istDateStr(-1);
      if (fromStr > yesterdayStr) return;
      const data = await cameraService.listVisitors(undefined, undefined, { from: fromStr, to: yesterdayStr });
      if (data && Array.isArray(data.visitors)) {
        const mapped = data.visitors.map(mapBackendVisitor);
        setVisitors((prev) => [...prev.filter((v) => isTodayPartition(v, todayStr)), ...mapped]);
      }
    } catch (_) {}
  };

  const clearAllVisitors = async () => {
    try {
      await cameraService.clearAllVisitors();
    } catch (e) {
      console.warn('Failed to clear visitors on backend:', e);
    }
    setVisitors([]);
    setStoreHours((prev) => ({
      ...prev,
      actualFirstEntryToday: null,
      actualLastExitToday: null,
    }));
    setSectionCounts({ sales: 0, accounts: 0 });
    setSectionOccupancy({ sales: 0, accounts: 0 });
    setStaffDepartmentDwell({});
    lastSyncedFootfallRef.current = 0;
    setLastSyncedFootfall(0);
    localStorage.removeItem('capermint_visitors');
    localStorage.removeItem('jms_visitors');
  };

  // Delete one IST day's visitors; returns the number deleted, or null on failure.
  const clearVisitorsForDay = async (date: string): Promise<number | null> => {
    const res = await cameraService.clearVisitorsForDay(date);
    if (!res) return null;
    setVisitors((prev) => prev.filter((v) => v.date !== date));
    if (date === istDateStr(0)) {
      setStoreHours((prev) => ({ ...prev, actualFirstEntryToday: null, actualLastExitToday: null }));
      setSectionCounts({ sales: 0, accounts: 0 });
      setSectionOccupancy({ sales: 0, accounts: 0 });
      lastSyncedFootfallRef.current = 0;
      setLastSyncedFootfall(0);
      await refreshVisitors();
    }
    return res.deleted_count ?? 0;
  };

  const deleteVisitor = async (visitorId: string): Promise<boolean> => {
    const target = visitors.find((v) => v.id === visitorId || v.visitorId === visitorId);
    if (!target) return false;
    const ok = await cameraService.deleteVisitor(target.visitorId || target.id);
    if (ok) setVisitors((prev) => prev.filter((v) => v !== target && v.id !== target.id));
    return ok;
  };

  const markVisitorAsEmployee = async (visitorId: string, employeeId: string) => {
    const target = visitors.find((v) => v.id === visitorId || v.visitorId === visitorId);
    if (!target) return { ok: false, error: 'Visitor not found' };
    const res = await cameraService.markVisitorAsEmployee(target.visitorId || target.id, employeeId);
    if (res.ok) setVisitors((prev) => prev.filter((v) => v !== target && v.id !== target.id));
    return res;
  };

  useEffect(() => {
    refreshVisitors();
    return startVisibilityInterval(refreshVisitors, 10000);
  }, []);

  // History changes rarely (tags/merges); refetch when the window widens and every 2 minutes.
  useEffect(() => {
    refreshVisitorHistory(visitorHistoryFrom);
    return startVisibilityInterval(() => refreshVisitorHistory(visitorHistoryFrom), 120000);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visitorHistoryFrom]);

  // Add new visitor
  const addNewVisitor = (record: Partial<VisitorRecord>) => {
    const now = new Date();
    const timeStr = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
    const count = visitors.length + 1;
    const newRecord: VisitorRecord = {
      id: `vis-${Date.now()}`,
      visitorId: `VIS-2026-${1040 + count}`,
      avatarUrl: record.avatarUrl || undefined,
      firstSeenTime: timeStr,
      lastSeenTime: null,
      exitTime: null,
      visitPurpose: record.visitPurpose || null,
      visitOutcome: record.visitOutcome || null,
      assignedSalesperson: record.assignedSalesperson || null,
      durationMinutes: 1,
      notes: 'Manual walk-in registered at reception',
      staffNotes: record.staffNotes || null,
      customerName: record.customerName || null,
      customerPhone: record.customerPhone || null,
      taggingStatus: record.visitPurpose ? 'Tagged' : 'Untagged',
      date: new Date().toISOString().split('T')[0],
      genderEstimated: record.genderEstimated || 'Male',
      ageGroupEstimated: record.ageGroupEstimated || '26-35',
      zoneEntered: record.zoneEntered || 'Main Showroom',
      confidenceScore: undefined,
      cameraSource: record.cameraSource || 'Reception Front Desk',
    };

    setVisitors((prev) => [newRecord, ...prev]);

    // Persist to backend database as manual walk-in
    cameraService.createWalkIn({
      visit_purpose: record.visitPurpose || undefined,
      visit_outcome: record.visitOutcome || undefined,
      assigned_salesperson: record.assignedSalesperson || undefined,
      notes: record.staffNotes || undefined,
      customer_name: record.customerName || undefined,
      customer_phone: record.customerPhone || undefined,
    }).then(() => {
      refreshVisitors();
    }).catch(() => {});

    // Update actual last exit or first entry in store hours if needed
    if (!storeHours.actualFirstEntryToday) {
      setStoreHours((prev) => ({ ...prev, actualFirstEntryToday: timeStr }));
    }
  };

  // Checkout visitor
  const checkoutVisitor = (visitorId: string) => {
    const now = new Date();
    const timeStr = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });

    setVisitors((prev) =>
      prev.map((v) => {
        if (v.id === visitorId || v.visitorId === visitorId) {
          // Keep the real duration; the backend recomputes it from entry/exit times on the next refresh.
          const duration = v.durationMinutes;
          return {
            ...v,
            lastSeenTime: timeStr,
            exitTime: timeStr,
            durationMinutes: duration,
            zoneDwell: v.zoneDwell || { [v.zoneEntered || 'Main Showroom']: `${duration} mins` },
          };
        }
        return v;
      })
    );

    const target = visitors.find((v) => v.id === visitorId || v.visitorId === visitorId);
    if (target) {
      cameraService.checkoutVisitor(target.visitorId || target.id, timeStr).catch(() => {});
    }

    setStoreHours((prev) => ({ ...prev, actualLastExitToday: timeStr }));
  };

  // Undo a wrongly recorded exit (server is the source of truth; refresh afterwards)
  const undoVisitorExit = async (visitorId: string): Promise<boolean> => {
    const target = visitors.find((v) => v.id === visitorId || v.visitorId === visitorId);
    if (!target) return false;
    const ok = await cameraService.undoVisitorExit(target.visitorId || target.id);
    if (ok) await refreshVisitors();
    return ok;
  };

  // Confirm a flagged exit match is correct (server clears the review flag; refresh afterwards)
  const confirmVisitorExit = async (visitorId: string): Promise<boolean> => {
    const target = visitors.find((v) => v.id === visitorId || v.visitorId === visitorId);
    if (!target) return false;
    const ok = await cameraService.confirmVisitorExit(target.visitorId || target.id);
    if (ok) await refreshVisitors();
    return ok;
  };

  // Admin: two records are the same person. Server keeps the earlier one; refresh afterwards.
  const mergeVisitors = async (visitorId: string, mergeWithId: string): Promise<{ ok: boolean; error?: string }> => {
    const a = visitors.find((v) => v.id === visitorId || v.visitorId === visitorId);
    const b = visitors.find((v) => v.id === mergeWithId || v.visitorId === mergeWithId);
    if (!a || !b) return { ok: false, error: 'Visitor not found.' };
    const result = await cameraService.mergeVisitors(a.visitorId || a.id, b.visitorId || b.id);
    if (result.ok) await refreshVisitors();
    return result;
  };

  // Attendance & Employee management
  const addEmployee =(newEmployee: Employee, initialAttendance?: AttendanceRecord) => {
    setEmployees((prev) => {
      const filtered = prev.filter((e) => e.id !== newEmployee.id);
      return [newEmployee, ...filtered];
    });
    if (initialAttendance) {
      setAttendance((prev) => {
        const filtered = prev.filter((a) => a.employeeId !== newEmployee.id);
        return [initialAttendance, ...filtered];
      });
    } else {
      const todayStr = new Date().toISOString().split('T')[0];
      const newAttendanceRecord: AttendanceRecord = {
        id: `att-${Date.now()}`,
        employeeId: newEmployee.id,
        employeeName: newEmployee.name,
        role: newEmployee.role,
        department: newEmployee.department,
        avatarUrl: newEmployee.avatarUrl,
        date: todayStr,
        checkInTime: null,
        checkOutTime: null,
        status: 'Absent',
        workHours: 0,
        method: 'CCTV AI Check-in',
      };
      setAttendance((prev) => {
        const filtered = prev.filter((a) => a.employeeId !== newEmployee.id);
        return [newAttendanceRecord, ...filtered];
      });
    }
  };

  const addEmployeePhotos = (employeeId: string, additionalPhotosCount: number, newAvatarUrl?: string) => {
    setEmployees((prev) =>
      prev.map((e) => {
        if (e.id === employeeId) {
          const currentCount = e.facePhotosCount || 1;
          return {
            ...e,
            avatarUrl: newAvatarUrl || e.avatarUrl,
            facePhotosCount: currentCount + additionalPhotosCount,
          };
        }
        return e;
      })
    );
    setAttendance((prev) =>
      prev.map((a) => {
        if (a.employeeId === employeeId) {
          const currentCount = a.facePhotosCount || 1;
          return {
            ...a,
            avatarUrl: newAvatarUrl || a.avatarUrl,
            facePhotosCount: currentCount + additionalPhotosCount,
          };
        }
        return a;
      })
    );
  };

  const updateEmployee = async (
    employeeId: string,
    updates: {
      name?: string;
      department?: string;
      role?: string;
      isActive?: boolean;
    }
  ): Promise<{ ok: boolean; error?: string }> => {
    const payload: Record<string, unknown> = {};
    if (updates.name !== undefined) payload.name = updates.name.trim();
    if (updates.department !== undefined) payload.department = updates.department.trim();
    if (updates.role !== undefined) payload.designation = updates.role.trim();
    if (updates.isActive !== undefined) payload.is_active = updates.isActive;

    try {
      const res = await fetch(`${FASTAPI_BASE_URL}/api/v1/employees/${encodeURIComponent(employeeId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        return { ok: false, error: body?.detail || `Failed to update employee (${res.status}).` };
      }
      const updated = await res.json();
      const nextName = updated.name ?? updates.name;
      const nextRole = updated.designation ?? updates.role;
      const nextDept = updated.department ?? updates.department;

      setEmployees((prev) =>
        prev.map((e) =>
          e.id === employeeId
            ? {
                ...e,
                ...(nextName !== undefined ? { name: nextName } : {}),
                ...(nextRole !== undefined ? { role: nextRole } : {}),
                ...(nextDept !== undefined ? { department: nextDept } : {}),
              }
            : e
        )
      );

      setAttendance((prev) =>
        prev.map((a) =>
          a.employeeId === employeeId
            ? {
                ...a,
                ...(nextName !== undefined ? { employeeName: nextName } : {}),
                ...(nextRole !== undefined ? { role: nextRole } : {}),
                ...(nextDept !== undefined ? { department: nextDept } : {}),
              }
            : a
        )
      );

      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Network error updating employee details.',
      };
    }
  };

  const refreshEmployees = async () => {
    try {
      const res = await fetch(`${FASTAPI_BASE_URL}/api/v1/employees`);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data)) {
          const mapped: Employee[] = data.map((d: any) => {
            const photo = d.photo_url
              ? (d.photo_url.startsWith('http') || d.photo_url.startsWith('data:') ? d.photo_url : `${FASTAPI_BASE_URL}${d.photo_url}`)
              : '';
            return {
              id: d.employee_id,
              name: d.name,
              role: d.designation || 'Staff',
              department: d.department || 'Sales',
              phone: '+91 98450 12345',
              email: `${d.employee_id.toLowerCase().replace(/[^a-z0-9]/g, '')}@capermintdealership.com`,
              avatarUrl: photo,
              facePhotosCount: d.face_photos_count ?? (d.has_face_registered ? 1 : 0),
            };
          });
          setEmployees(mapped);
        }
      }
    } catch (err) {
      console.warn('Backend refreshEmployees failed:', err);
    }
  };

  const findAttendanceRecord = (recordId: string): AttendanceRecord | undefined =>
    attendance.find((item) => item.id === recordId) ||
    attendanceLookupRef.current.get(recordId);

  const patchAttendanceRecord = (recordId: string, updater: (item: AttendanceRecord) => AttendanceRecord) => {
    setAttendance((prev) => prev.map((item) => (item.id === recordId ? updater(item) : item)));
    const existing = attendanceLookupRef.current.get(recordId);
    if (existing) attendanceLookupRef.current.set(recordId, updater(existing));
  };

  const markAttendance = async (
    recordId: string,
    status: AttendanceRecord['status'],
    checkInTime?: string,
    checkOutTime?: string
  ): Promise<{ ok: boolean; error?: string }> => {
    const target = findAttendanceRecord(recordId);
    if (!target) return { ok: false, error: 'Attendance record not found.' };

    const isCleared = status === 'Absent' || status === 'On Leave';

    const toIsoForDate = (dateStr: string, timeStr?: string): string | null => {
      if (!timeStr || !timeStr.trim()) return null;
      const match = timeStr.trim().match(/^(\d{1,2}):(\d{2})(?:\s*(AM|PM))?$/i);
      if (!match) return null;
      let hours = parseInt(match[1], 10);
      const minutes = parseInt(match[2], 10);
      const meridiem = match[3]?.toUpperCase();
      if (meridiem === 'PM' && hours < 12) hours += 12;
      if (meridiem === 'AM' && hours === 12) hours = 0;
      if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
      const [y, m, d] = dateStr.split('-').map((n) => parseInt(n, 10));
      if (!y || !m || !d) return null;
      return new Date(y, m - 1, d, hours, minutes, 0).toISOString();
    };

    const firstCheckInIso = isCleared ? null : toIsoForDate(target.date, checkInTime);
    if (!isCleared && checkInTime && checkInTime.trim() && !firstCheckInIso) {
      return { ok: false, error: 'Invalid check-in time format.' };
    }
    const lastCheckOutIso = isCleared ? null : toIsoForDate(target.date, checkOutTime);
    if (!isCleared && checkOutTime && checkOutTime.trim() && !lastCheckOutIso) {
      return { ok: false, error: 'Invalid check-out time format.' };
    }

    const backendStatus =
      status === 'Present'
        ? 'PRESENT'
        : status === 'Late'
        ? 'LATE'
        : status === 'On Leave'
        ? 'ON_LEAVE'
        : 'ABSENT';

    attendanceMutationSeqRef.current += 1;
    try {
      const res = await fetch(`${FASTAPI_BASE_URL}/api/v1/attendance/override`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employee_id: target.employeeId,
          date: target.date,
          status: backendStatus,
          first_check_in: firstCheckInIso,
          last_check_out: lastCheckOutIso,
        }),
      });
      if (!res.ok) {
        let detail = `Override failed (${res.status}).`;
        try {
          const body = await res.json();
          if (typeof body?.detail === 'string') detail = body.detail;
        } catch {
          /* non-JSON error body */
        }
        console.warn('Backend attendance override failed:', res.status, detail);
        return { ok: false, error: detail };
      }
      const r = await res.json();
      const fmt = (iso?: string | null) =>
        iso ? new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }) : null;
      const img = (u?: string | null) =>
        u ? (u.startsWith('http') || u.startsWith('data:') ? u : `${FASTAPI_BASE_URL}${u}`) : null;
      // Use the server's photos and segments: an edited or cleared check-out drops the camera's
      // check-out photo, so the old one must not linger in local state.
      const freshSegments = Array.isArray(r.segments)
        ? r.segments.map((s: any) => ({
            checkIn: fmt(s.check_in),
            checkOut: fmt(s.check_out),
            checkInImageUrl: img(s.check_in_image_url),
            checkOutImageUrl: img(s.check_out_image_url),
          }))
        : [];
      patchAttendanceRecord(recordId, (item) => ({
        ...item,
        status:
          r.status === 'PRESENT'
            ? 'Present'
            : r.status === 'LATE'
            ? 'Late'
            : r.status === 'HALF_DAY'
            ? 'Present'
            : r.status === 'ON_LEAVE'
            ? 'On Leave'
            : r.status === 'ENTRY_NOT_CAPTURED'
            ? 'Entry Not Captured'
            : 'Absent',
        checkInTime: fmt(r.first_check_in),
        checkOutTime: fmt(r.last_check_out),
        checkInImageUrl: img(r.check_in_image_url),
        checkOutImageUrl: r.last_check_out ? img(r.check_out_image_url) : null,
        segments: isCleared ? [] : freshSegments,
        lateMinutes: r.late_minutes ?? 0,
        workHours: r.total_work_hours || 0,
        method: r.entry_review === 'CONFIRMED' ? 'Owner-confirmed sighting' : 'Manual Override',
      }));
      attendanceMutationSeqRef.current += 1;
      return { ok: true };
    } catch (err) {
      console.warn('Backend attendance override failed:', err);
      return { ok: false, error: 'Backend not reachable.' };
    }
  };

  /** Owner confirms (check-in at first sighting) or rejects (absent) an 'Entry Not Captured' day. */
  const reviewEntry = async (
    recordId: string,
    action: 'CONFIRM' | 'REJECT',
    checkInIso?: string | null
  ): Promise<{ ok: boolean; error?: string }> => {
    const target = findAttendanceRecord(recordId);
    if (!target) return { ok: false, error: 'Attendance record not found.' };
    attendanceMutationSeqRef.current += 1;
    try {
      const res = await fetch(`${FASTAPI_BASE_URL}/api/v1/attendance/review-entry`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employee_id: target.employeeId,
          date: target.date,
          action,
          check_in_time: action === 'CONFIRM' && checkInIso ? checkInIso : null,
        }),
      });
      if (!res.ok) {
        let detail = `Request failed (${res.status}).`;
        try {
          const body = await res.json();
          if (typeof body?.detail === 'string') detail = body.detail;
        } catch {
          /* non-JSON error body */
        }
        console.warn('Entry review failed:', res.status, detail);
        return { ok: false, error: detail };
      }
      const r = await res.json();
      const fmt = (iso?: string | null) =>
        iso ? new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }) : null;
      patchAttendanceRecord(recordId, (item) => ({
        ...item,
        status: r.status === 'LATE' ? 'Late' : r.status === 'ABSENT' ? 'Absent' : 'Present',
        checkInTime: fmt(r.first_check_in),
        checkInImageUrl: action === 'CONFIRM' ? item.firstSeenImageUrl : null,
        lateMinutes: r.late_minutes ?? 0,
        method: action === 'CONFIRM' ? 'Owner-confirmed sighting' : item.method,
      }));
      attendanceMutationSeqRef.current += 1;
      return { ok: true };
    } catch (err) {
      console.warn('Backend entry review failed:', err);
      return { ok: false, error: 'Backend not reachable.' };
    }
  };

  const quickCheckInEmployee = async (employeeId: string) => {
    const now = new Date();
    const fmt = (iso?: string | null) =>
      iso ? new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }) : null;
    const img = (u?: string | null) =>
      u ? (u.startsWith('http') || u.startsWith('data:') ? u : `${FASTAPI_BASE_URL}${u}`) : null;
    const timeStr = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
    let previousRecord: AttendanceRecord | undefined;
    attendanceMutationSeqRef.current += 1;
    pendingPunchCountRef.current += 1;
    setAttendance((prev) =>
      prev.map((item) => {
        if (item.employeeId === employeeId) {
          previousRecord = item;
          return {
            ...item,
            checkInTime: timeStr,
            status: 'Present',
            method: 'Manual Override',
          };
        }
        return item;
      })
    );

    try {
      const res = await fetch(`${FASTAPI_BASE_URL}/api/v1/attendance/punch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employee_id: employeeId,
          event_type: 'CHECK_IN',
          confidence: 1.0,
        }),
      });
      if (!res.ok) {
        console.warn('Backend quick check-in failed:', res.status);
        if (previousRecord) {
          const rollback = previousRecord;
          setAttendance((prev) => prev.map((item) => (item.employeeId === employeeId ? rollback : item)));
        }
        return;
      }
      const r = await res.json();
      setAttendance((prev) =>
        prev.map((item) => {
          if (item.employeeId !== employeeId) return item;
          return {
            ...item,
            checkInTime: fmt(r.first_check_in) ?? item.checkInTime,
            checkOutTime: r.last_check_out ? fmt(r.last_check_out) : null,
            checkInImageUrl: img(r.check_in_image_url) ?? item.checkInImageUrl,
            status:
              r.status === 'LATE'
                ? 'Late'
                : r.status === 'ABSENT'
                ? 'Absent'
                : r.status === 'ON_LEAVE'
                ? 'On Leave'
                : 'Present',
            workHours: r.total_work_hours ?? item.workHours,
          };
        })
      );
    } catch (err) {
      console.warn('Backend quick check-in failed:', err);
      if (previousRecord) {
        const rollback = previousRecord;
        setAttendance((prev) => prev.map((item) => (item.employeeId === employeeId ? rollback : item)));
      }
    } finally {
      pendingPunchCountRef.current = Math.max(0, pendingPunchCountRef.current - 1);
      attendanceMutationSeqRef.current += 1;
    }
  };

  const quickCheckOutEmployee = async (employeeId: string) => {
    const now = new Date();
    const fmt = (iso?: string | null) =>
      iso ? new Date(iso).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true }) : null;
    const img = (u?: string | null) =>
      u ? (u.startsWith('http') || u.startsWith('data:') ? u : `${FASTAPI_BASE_URL}${u}`) : null;
    const timeStr = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
    let previousRecord: AttendanceRecord | undefined;
    attendanceMutationSeqRef.current += 1;
    pendingPunchCountRef.current += 1;
    setAttendance((prev) =>
      prev.map((item) => {
        if (item.employeeId === employeeId) {
          previousRecord = item;
          // A manual checkout has no photo: never keep an earlier camera checkout's photo.
          const segs = item.segments ? [...item.segments] : [];
          const last = segs[segs.length - 1];
          if (last && last.checkIn && !last.checkOut) {
            segs[segs.length - 1] = { ...last, checkOut: timeStr, checkOutImageUrl: null };
          }
          return {
            ...item,
            checkOutTime: timeStr,
            checkOutImageUrl: null,
            segments: segs,
            method: 'Manual Override',
          };
        }
        return item;
      })
    );

    try {
      const res = await fetch(`${FASTAPI_BASE_URL}/api/v1/attendance/punch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          employee_id: employeeId,
          event_type: 'CHECK_OUT',
          confidence: 1.0,
        }),
      });
      if (!res.ok) {
        console.warn('Backend quick check-out failed:', res.status);
        if (previousRecord) {
          const rollback = previousRecord;
          setAttendance((prev) => prev.map((item) => (item.employeeId === employeeId ? rollback : item)));
        }
        return;
      }
      const r = await res.json();
      setAttendance((prev) =>
        prev.map((item) => {
          if (item.employeeId !== employeeId) return item;
          return {
            ...item,
            checkInTime: fmt(r.first_check_in) ?? item.checkInTime,
            checkOutTime: fmt(r.last_check_out) ?? item.checkOutTime,
            checkOutImageUrl: img(r.check_out_image_url),
            workHours: r.total_work_hours ?? item.workHours,
          };
        })
      );
    } catch (err) {
      console.warn('Backend quick check-out failed:', err);
      if (previousRecord) {
        const rollback = previousRecord;
        setAttendance((prev) => prev.map((item) => (item.employeeId === employeeId ? rollback : item)));
      }
    } finally {
      pendingPunchCountRef.current = Math.max(0, pendingPunchCountRef.current - 1);
      attendanceMutationSeqRef.current += 1;
    }
  };

  const updateStoreHours = (newHours: Partial<StoreHoursConfig>) => {
    setStoreHours((prev) => ({ ...prev, ...newHours }));
    // Operating hours are every employee's shift: the backend measures lateness from the opening
    // time and re-evaluates today's check-ins when they change.
    if (newHours.openingTime || newHours.closingTime) {
      pushShowroomHours(
        newHours.openingTime ?? storeHours.openingTime,
        newHours.closingTime ?? storeHours.closingTime
      );
    }
  };

  const updateShowroomSettings = (newSettings: Partial<ShowroomSettings>) => {
    setShowroomSettings((prev) => ({ ...prev, ...newSettings }));
  };

  const waitingConfig: WaitingTimeConfig = useMemo(() => {
    return {
      slaCutoffMinutes: showroomSettings.waitingConfig?.slaCutoffMinutes ?? 15,
      warningThresholdMinutes: showroomSettings.waitingConfig?.warningThresholdMinutes ?? 5,
      staffProximityMeters: showroomSettings.waitingConfig?.staffProximityMeters ?? 2.2,
      soundAlertEnabled: showroomSettings.waitingConfig?.soundAlertEnabled ?? true,
      excludeDepartmentZones: showroomSettings.waitingConfig?.excludeDepartmentZones ?? true,
    };
  }, [showroomSettings.waitingConfig]);

  const updateWaitingConfig = (config: Partial<WaitingTimeConfig>) => {
    setShowroomSettings((prev) => {
      const current = prev.waitingConfig || {
        slaCutoffMinutes: 15,
        warningThresholdMinutes: 5,
        staffProximityMeters: 2.2,
        soundAlertEnabled: true,
        excludeDepartmentZones: true,
      };
      return {
        ...prev,
        waitingConfig: {
          ...current,
          ...config,
        },
      };
    });
  };

  const taggingConfig: VisitorTaggingConfig = useMemo(() => {
    const saved = showroomSettings.taggingConfig;
    if (!saved) return DEFAULT_TAGGING_CONFIG;
    const purposes =
      Array.isArray(saved.purposes) && saved.purposes.length > 0 ? saved.purposes : DEFAULT_TAGGING_CONFIG.purposes;
    const presetId = saved.presetId || DEFAULT_TAGGING_CONFIG.presetId;
    return {
      presetId,
      storeProfiles: normalizeStoreProfiles(saved.storeProfiles, presetId, purposes),
      purposes,
      staffFieldLabel: saved.staffFieldLabel || DEFAULT_TAGGING_CONFIG.staffFieldLabel,
      notesFieldLabel: saved.notesFieldLabel || DEFAULT_TAGGING_CONFIG.notesFieldLabel,
      notesPlaceholder: saved.notesPlaceholder || DEFAULT_TAGGING_CONFIG.notesPlaceholder,
      requireManualPurpose: saved.requireManualPurpose ?? DEFAULT_TAGGING_CONFIG.requireManualPurpose,
    };
  }, [showroomSettings.taggingConfig]);

  const applyTaggingConfigLocally = (config: VisitorTaggingConfig) => {
    setShowroomSettings((prev) =>
      JSON.stringify(prev.taggingConfig) === JSON.stringify(config) ? prev : { ...prev, taggingConfig: config }
    );
  };

  // The backend copy (tagging_config.json) is shared by every dashboard browser; localStorage only
  // caches it. Adopt the backend's value on load and every minute; if it was never saved there,
  // push the config saved in this browser (same approach as showroom hours).
  useEffect(() => {
    let cancelled = false;
    const sync = async (pushIfMissing: boolean) => {
      const remote = await cameraService.getTaggingConfig();
      if (cancelled) return;
      if (remote) {
        applyTaggingConfigLocally(remote);
      } else if (pushIfMissing && showroomSettings.taggingConfig) {
        await cameraService.saveTaggingConfig(showroomSettings.taggingConfig);
      }
    };
    sync(true);
    const stopPolling = startVisibilityInterval(() => sync(false), 60000);
    return () => {
      cancelled = true;
      stopPolling();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const updateTaggingConfig = async (
    config: Partial<VisitorTaggingConfig>,
  ): Promise<{ ok: boolean; error?: string }> => {
    const next: VisitorTaggingConfig = { ...taggingConfig, ...config };
    const result = await cameraService.saveTaggingConfig(next);
    if (!result.ok) return { ok: false, error: result.error };
    applyTaggingConfigLocally(next);
    return { ok: true };
  };

  const activePurposes = useMemo(
    () => taggingConfig.purposes.filter((p) => p.isActive),
    [taggingConfig.purposes],
  );

  const purposeColorMap = useMemo(() => {
    const map: Record<string, string> = { ...PURPOSE_COLORS };
    for (const p of taggingConfig.purposes) {
      map[p.label] = p.color;
    }
    return map;
  }, [taggingConfig.purposes]);

  const toggleLiveSimulation = () => {
    setIsLiveSimulationActive((prev) => !prev);
  };

  // Live CCTV Event Simulator (Disabled: strictly real detections from edge camera)
  useEffect(() => {
    // No mock visitors are generated; visitor registry is strictly populated via local camera AI detections
  }, []);

  // Section tracking state
  const [sectionCounts, setSectionCounts] = useState<{ sales: number; accounts: number; [key: string]: number }>({
    sales: 0,
    accounts: 0,
  });
  const [sectionOccupancy, setSectionOccupancy] = useState<{ sales: number; accounts: number; [key: string]: number }>({
    sales: 0,
    accounts: 0,
  });
  const [staffDepartmentDwell, setStaffDepartmentDwell] = useState<Record<string, {
    name: string;
    department_id: string;
    department_name: string;
    dwell_seconds: number;
    dwell_formatted: string;
    is_active?: boolean;
    total_seconds?: number;
    total_formatted?: string;
    visits?: number;
  }>>({});

  const [departments, setDepartments] = useState<DepartmentModel[]>([]);
  const departmentsRef = React.useRef<DepartmentModel[]>([]);
  departmentsRef.current = departments;

  const refreshDepartments = async () => {
    try {
      const data = await cameraService.listDepartments();
      if (data && Array.isArray(data)) {
        setDepartments(data);
        const validIds = new Set(data.filter((d) => d.is_active !== false).map((d) => d.id.toLowerCase()));
        setSectionCounts((prev) => {
          const next: Record<string, number> = {};
          for (const [k, v] of Object.entries(prev)) {
            if (validIds.has(k.toLowerCase())) {
              next[k] = v;
            }
          }
          return next as any;
        });
        setSectionOccupancy((prev) => {
          const next: Record<string, number> = {};
          for (const [k, v] of Object.entries(prev)) {
            if (validIds.has(k.toLowerCase())) {
              next[k] = v;
            }
          }
          return next as any;
        });
      }
    } catch (e) {
      console.warn('[ShowroomContext] Failed to load departments:', e);
    }
  };

  useEffect(() => {
    refreshDepartments();
    return startVisibilityInterval(refreshDepartments, 60000);
  }, []);

  // Real-time backend footfall polling (receives live entries from local AI detector / edge client)
  const [lastSyncedFootfall, setLastSyncedFootfall] = useState<number | null>(null);
  const lastSyncedFootfallRef = React.useRef<number | null>(null);

  useEffect(() => {
    let isMounted = true;

    const pollFootfall = async (): Promise<boolean> => {
      try {
        const data = await cameraService.getFootfall();
        if (!isMounted) return true;
        if (!data) return false;

        const activeIds = new Set(
          departmentsRef.current.filter((d) => d.is_active !== false).map((d) => d.id.toLowerCase()),
        );

        if (data.section_counts) {
          setSectionCounts((prev) => {
            const next: Record<string, number> = {};
            const source = { ...prev, ...data.section_counts };
            for (const [k, v] of Object.entries(source)) {
              if (activeIds.size === 0 || activeIds.has(k.toLowerCase())) {
                next[k] = v;
              }
            }
            return next as any;
          });
        }
        if (data.section_occupancy) {
          setSectionOccupancy((prev) => {
            const next: Record<string, number> = {};
            const source = { ...prev, ...data.section_occupancy };
            for (const [k, v] of Object.entries(source)) {
              if (activeIds.size === 0 || activeIds.has(k.toLowerCase())) {
                next[k] = v;
              }
            }
            return next as any;
          });
        }
        if (data.staff_dwell) {
          setStaffDepartmentDwell(data.staff_dwell);
        }

        const backendTotal = typeof data.total_entries === 'number' ? data.total_entries : 0;

        // Sync edge detector line crossing count via ref so updates don't tear down and re-trigger polling.
        const prevTotal = lastSyncedFootfallRef.current;
        if (prevTotal === null || prevTotal !== backendTotal) {
          if (prevTotal !== null && backendTotal > prevTotal) {
            const newEntriesCount = backendTotal - prevTotal;
            setLastSimulatedEvent(`Local AI Edge: Registered ${newEntriesCount} new visitor entry count from local camera.`);
          }
          lastSyncedFootfallRef.current = backendTotal;
          setLastSyncedFootfall(backendTotal);
        }
        return true;
      } catch {
        return false;
      }
    };

    pollFootfall();
    const stopPolling = startVisibilityInterval(pollFootfall, 5000);

    return () => {
      isMounted = false;
      stopPolling();
    };
  }, []);

  // Dynamic analytics calculations for any requested period
  const getMetricsForPeriod = useCallback((
    period: DateFilterOption,
    customRange: { start: string; end: string } = { start: '', end: '' },
  ): ShowroomMetrics => {
    // Current IST date strings
    const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const yesterdayObj = new Date();
    yesterdayObj.setDate(yesterdayObj.getDate() - 1);
    const yesterdayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(yesterdayObj);

    // Active visitors filtered by requested period
    let activeVisitors = visitors;
    if (period === 'today') {
      activeVisitors = visitors.filter((v) => !v.date || v.date === todayStr);
    } else if (period === 'yesterday') {
      activeVisitors = visitors.filter((v) => v.date === yesterdayStr);
    } else if (period === 'last7' || period === 'last30') {
      const startObj = new Date();
      startObj.setDate(startObj.getDate() - (period === 'last7' ? 6 : 29));
      const startStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(startObj);
      activeVisitors = visitors.filter((v) => !!v.date && v.date >= startStr && v.date <= todayStr);
    } else if (period === 'custom') {
      const { start, end } = customRange;
      activeVisitors =
        !start && !end
          ? []
          : visitors.filter((v) => !!v.date && (!start || v.date >= start) && (!end || v.date <= end));
    }

    // Total visitors
    const totalVisitors = activeVisitors.length;

    // Walk-in to booking conversion. Only sales-purpose visits are prospects (service, spares and
    // deliveries are not); a booking is the Booked outcome, or a booking-type purpose tagged before
    // outcomes existed.
    const purposeByLabel = new Map(taggingConfig.purposes.map((p) => [p.label, p]));
    const isSalesVisit = (v: VisitorRecord) =>
      !!v.visitPurpose && isSalesPurpose(purposeByLabel.get(v.visitPurpose) ?? { label: v.visitPurpose });
    const outcomeOf = (v: VisitorRecord): VisitOutcome | null =>
      v.visitOutcome ?? (isBookingPurpose(v.visitPurpose) ? 'Booked' : null);
    const pct = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 100) : 0);

    const salesVisits = activeVisitors.filter(isSalesVisit);
    const bookedVisits = salesVisits.filter((v) => outcomeOf(v) === 'Booked');
    const conversion: ConversionStats = {
      salesVisitors: salesVisits.length,
      booked: bookedVisits.length,
      followUp: salesVisits.filter((v) => outcomeOf(v) === 'Follow-up').length,
      notInterested: salesVisits.filter((v) => outcomeOf(v) === 'Not interested').length,
      outcomeMissing: salesVisits.filter((v) => outcomeOf(v) === null).length,
      conversionPct: pct(bookedVisits.length, salesVisits.length),
      taggingCoveragePct: pct(activeVisitors.filter((v) => !!v.visitPurpose).length, totalVisitors),
    };

    const bySalesperson = new Map<string, { handled: number; booked: number }>();
    salesVisits.forEach((v) => {
      const name = v.assignedSalesperson || 'Unassigned';
      const row = bySalesperson.get(name) ?? { handled: 0, booked: 0 };
      row.handled += 1;
      if (outcomeOf(v) === 'Booked') row.booked += 1;
      bySalesperson.set(name, row);
    });
    const salespersonConversion: SalespersonConversion[] = [...bySalesperson.entries()]
      .map(([name, r]) => ({ name, handled: r.handled, booked: r.booked, conversionPct: pct(r.booked, r.handled) }))
      .sort((a, b) => b.booked - a.booked || b.conversionPct - a.conversionPct || b.handled - a.handled);

    // Real yesterday count & comparison
    const yesterdayVisitors = visitors.filter((v) => v.date === yesterdayStr).length;
    let comparisonYesterdayPct = 0;
    if (yesterdayVisitors > 0) {
      comparisonYesterdayPct = Math.round(((totalVisitors - yesterdayVisitors) / yesterdayVisitors) * 100);
    } else if (totalVisitors > 0) {
      comparisonYesterdayPct = 100;
    } else {
      comparisonYesterdayPct = 0;
    }

    // Employees attendance
    const employeesTotal = attendance.length;
    const employeesPresent = attendance.filter((a) => a.status === 'Present').length;
    const employeesAbsent = attendance.filter((a) => a.status === 'Absent').length;
    const employeesLate = attendance.filter((a) => a.status === 'Late').length;
    const employeesOnLeave = attendance.filter((a) => a.status === 'On Leave').length;
    const employeesOnDuty = attendance.filter((a) => a.status === 'Present' || a.status === 'Late').length;

    // Real-time hourly footfall distribution across 11 contiguous bins [09:00 - 20:00]
    const BASE_HOURLY_SLOTS = [
      { hour: '09:00 - 10:00 AM', startH: 9, endH: 10 },
      { hour: '10:00 - 11:00 AM', startH: 10, endH: 11 },
      { hour: '11:00 - 12:00 PM', startH: 11, endH: 12 },
      { hour: '12:00 - 01:00 PM', startH: 12, endH: 13 },
      { hour: '01:00 - 02:00 PM', startH: 13, endH: 14 },
      { hour: '02:00 - 03:00 PM', startH: 14, endH: 15 },
      { hour: '03:00 - 04:00 PM', startH: 15, endH: 16 },
      { hour: '04:00 - 05:00 PM', startH: 16, endH: 17 },
      { hour: '05:00 - 06:00 PM', startH: 17, endH: 18 },
      { hour: '06:00 - 07:00 PM', startH: 18, endH: 19 },
      { hour: '07:00 - 08:00 PM', startH: 19, endH: 20 },
      { hour: '08:00 - 09:00 PM', startH: 20, endH: 21 },
    ];

    const hourlyChartData: HourlyFootfall[] = BASE_HOURLY_SLOTS.map((s) => ({
      hour: s.hour,
      visitors: 0,
      testRides: 0,
      deliveries: 0,
      salesVisitors: 0,
      booked: 0,
    }));

    const getSlotIndexForTime = (firstSeenTime?: string | null): number => {
      if (!firstSeenTime) return -1;
      const match = firstSeenTime.match(/(\d+):(\d+)\s*(AM|PM)?/i);
      if (!match) return -1;
      let hour24 = parseInt(match[1], 10);
      const ampm = match[3]?.toUpperCase();
      if (ampm === 'PM' && hour24 < 12) hour24 += 12;
      if (ampm === 'AM' && hour24 === 12) hour24 = 0;
      const slotIdx = BASE_HOURLY_SLOTS.findIndex((s) => hour24 >= s.startH && hour24 < s.endH);
      return slotIdx !== -1 ? slotIdx : (hour24 < 9 ? 0 : BASE_HOURLY_SLOTS.length - 1);
    };

    activeVisitors.forEach((v) => {
      const targetIdx = getSlotIndexForTime(v.firstSeenTime);
      if (targetIdx >= 0) {
        hourlyChartData[targetIdx].visitors += 1;
        if (v.visitPurpose === 'Test Ride') {
          hourlyChartData[targetIdx].testRides += 1;
        } else if (v.visitPurpose === 'Vehicle Delivery') {
          hourlyChartData[targetIdx].deliveries += 1;
        }
        if (isSalesVisit(v)) {
          hourlyChartData[targetIdx].salesVisitors += 1;
          if (outcomeOf(v) === 'Booked') hourlyChartData[targetIdx].booked += 1;
        }
      }
    });

    // Last 7 days hourly average (excluding today, divided by active days in the past 7 days)
    const sevenDaysAgoObj = new Date();
    sevenDaysAgoObj.setDate(sevenDaysAgoObj.getDate() - 7);
    const sevenDaysAgoStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(sevenDaysAgoObj);
    const past7Visitors = visitors.filter((v) => !!v.date && v.date >= sevenDaysAgoStr && v.date < todayStr);
    const last7ActiveDays = new Set(past7Visitors.map((v) => v.date)).size;
    const past7HourlyCounts = new Array(BASE_HOURLY_SLOTS.length).fill(0);
    past7Visitors.forEach((v) => {
      const targetIdx = getSlotIndexForTime(v.firstSeenTime);
      if (targetIdx >= 0) past7HourlyCounts[targetIdx] += 1;
    });
    const last7HourlyAvg = past7HourlyCounts.map((count) =>
      last7ActiveDays > 0 ? Math.round((count / last7ActiveDays) * 10) / 10 : 0
    );

    let busiestHour = 'N/A';
    let busiestHourCount = 0;

    hourlyChartData.forEach((slot) => {
      if (slot.visitors > busiestHourCount) {
        busiestHour = slot.hour;
        busiestHourCount = slot.visitors;
      }
    });

    const morningTraffic = hourlyChartData.slice(0, 4).reduce((sum, s) => sum + s.visitors, 0);
    const afternoonTraffic = hourlyChartData.slice(4, 8).reduce((sum, s) => sum + s.visitors, 0);
    const eveningTraffic = hourlyChartData.slice(8).reduce((sum, s) => sum + s.visitors, 0);

    // Duration calculation for completed visits
    const finishedVisits = activeVisitors.filter((v) => v.exitTime !== null && v.durationMinutes > 0);
    const durations = finishedVisits.map((v) => v.durationMinutes).sort((a, b) => a - b);

    const avgDurationMinutes =
      durations.length > 0 ? Math.round(durations.reduce((sum, d) => sum + d, 0) / durations.length) : 0;

    let medianDurationMinutes = 0;
    if (durations.length > 0) {
      const mid = Math.floor(durations.length / 2);
      medianDurationMinutes =
        durations.length % 2 !== 0 ? durations[mid] : Math.round((durations[mid - 1] + durations[mid]) / 2);
    }

    const shortestDurationMinutes = durations.length > 0 ? durations[0] : 0;
    const longestDurationMinutes = durations.length > 0 ? durations[durations.length - 1] : 0;

    // Duration distribution buckets
    const bucketCounts = {
      '< 10 mins': 0,
      '10 - 20 mins': 0,
      '20 - 40 mins': 0,
      '40 - 60 mins': 0,
      '60+ mins': 0,
    };

    finishedVisits.forEach((v) => {
      if (v.durationMinutes < 10) bucketCounts['< 10 mins']++;
      else if (v.durationMinutes <= 20) bucketCounts['10 - 20 mins']++;
      else if (v.durationMinutes <= 40) bucketCounts['20 - 40 mins']++;
      else if (v.durationMinutes <= 60) bucketCounts['40 - 60 mins']++;
      else bucketCounts['60+ mins']++;
    });

    // Conversion per duration bucket (finished sales visits only)
    const bucketOf = (m: number) =>
      m < 10 ? 0 : m <= 20 ? 1 : m <= 40 ? 2 : m <= 60 ? 3 : 4;
    const bucketSales = [0, 0, 0, 0, 0];
    const bucketBooked = [0, 0, 0, 0, 0];
    finishedVisits.filter(isSalesVisit).forEach((v) => {
      const b = bucketOf(v.durationMinutes);
      bucketSales[b] += 1;
      if (outcomeOf(v) === 'Booked') bucketBooked[b] += 1;
    });

    const totalFinished = finishedVisits.length;
    const durationDistribution: DurationDistribution[] = [
      {
        range: '< 10 mins (Quick inquiry)',
        count: bucketCounts['< 10 mins'],
        percentage: totalFinished > 0 ? Math.round((bucketCounts['< 10 mins'] / totalFinished) * 100) : 0,
        avgConversion: pct(bucketBooked[0], bucketSales[0]),
      },
      {
        range: '10 - 20 mins (Product look)',
        count: bucketCounts['10 - 20 mins'],
        percentage: totalFinished > 0 ? Math.round((bucketCounts['10 - 20 mins'] / totalFinished) * 100) : 0,
        avgConversion: pct(bucketBooked[1], bucketSales[1]),
      },
      {
        range: '20 - 40 mins (Discussion/Demo)',
        count: bucketCounts['20 - 40 mins'],
        percentage: totalFinished > 0 ? Math.round((bucketCounts['20 - 40 mins'] / totalFinished) * 100) : 0,
        avgConversion: pct(bucketBooked[2], bucketSales[2]),
      },
      {
        range: '40 - 60 mins (Test ride/Finance)',
        count: bucketCounts['40 - 60 mins'],
        percentage: totalFinished > 0 ? Math.round((bucketCounts['40 - 60 mins'] / totalFinished) * 100) : 0,
        avgConversion: pct(bucketBooked[3], bucketSales[3]),
      },
      {
        range: '60+ mins (Booking/Delivery)',
        count: bucketCounts['60+ mins'],
        percentage: totalFinished > 0 ? Math.round((bucketCounts['60+ mins'] / totalFinished) * 100) : 0,
        avgConversion: pct(bucketBooked[4], bucketSales[4]),
      },
    ];

    // Visit purpose distribution
    const taggedVisits = activeVisitors.filter((v) => v.visitPurpose !== null);
    const untaggedCount = activeVisitors.filter((v) => !v.visitPurpose).length;
    const taggedCount = taggedVisits.length;

    const purposeCounts: Record<string, number> = {};
    for (const p of taggingConfig.purposes) {
      purposeCounts[p.label] = 0;
    }

    taggedVisits.forEach((v) => {
      if (v.visitPurpose) {
        purposeCounts[v.visitPurpose] = (purposeCounts[v.visitPurpose] || 0) + 1;
      }
    });

    const purposeDistribution: PurposeDistribution[] = Object.keys(purposeCounts).map((p) => {
      const count = purposeCounts[p];
      return {
        purpose: p,
        count,
        percentage: totalVisitors > 0 ? Math.round((count / totalVisitors) * 100) : 0,
        color: purposeColorMap[p] || '#94a3b8',
      };
    });

    const cutoffSec = (waitingConfig.slaCutoffMinutes || 15) * 60;
    const unattendedWaitingCount = activeVisitors.filter((v) => v.isWaiting && !v.exitTime && !v.assignedSalesperson).length;
    // A breach is a historical fact for the visit: it stays counted after staff
    // assist the visitor or the visitor leaves (walk-outs after a long wait are
    // exactly what the SLA should flag).
    const breachVisitors = activeVisitors
      .filter((v) => Boolean(v.waitingBreach) || (v.waitingSeconds || 0) >= cutoffSec)
      .sort((a, b) => (b.waitingSeconds || 0) - (a.waitingSeconds || 0));
    const waitingBreachCount = breachVisitors.length;
    // Subset that still needs action right now.
    const activeBreachCount = breachVisitors.filter((v) => v.isWaiting && !v.exitTime && !v.assignedSalesperson).length;
    const currentlyWaitingVisitors = activeVisitors
      .filter((v) => v.isWaiting && !v.exitTime && !v.assignedSalesperson)
      .sort((a, b) => (b.waitingSeconds || 0) - (a.waitingSeconds || 0));

    const waitingVisits = activeVisitors.filter((v) => (v.waitingSeconds || 0) > 0);
    const avgWaitingSeconds = waitingVisits.length > 0
      ? Math.round(waitingVisits.reduce((acc, v) => acc + (v.waitingSeconds || 0), 0) / waitingVisits.length)
      : 0;
    const wMins = Math.floor(avgWaitingSeconds / 60);
    const wSecs = avgWaitingSeconds % 60;
    const avgWaitingFormatted = wMins > 0 ? `${wMins}m ${wSecs < 10 ? '0' : ''}${wSecs}s` : `${wSecs}s`;

    const longestWaitingSeconds = activeVisitors.length > 0
      ? Math.max(...activeVisitors.map((v) => v.waitingSeconds || 0), 0)
      : 0;

    const slaCompliancePct = totalVisitors > 0
      ? Math.max(0, Math.round(((totalVisitors - waitingBreachCount) / totalVisitors) * 100))
      : 100;

    const virtualLineCrossings = lastSyncedFootfall ?? 0;

    return {
      virtualLineCrossings,
      totalVisitors,
      comparisonYesterdayPct,
      yesterdayVisitors,
      employeesTotal,
      employeesPresent,
      employeesAbsent,
      employeesOnDuty,
      employeesLate,
      employeesOnLeave,
      busiestHour,
      busiestHourCount,
      morningTraffic,
      afternoonTraffic,
      eveningTraffic,
      avgDurationMinutes,
      medianDurationMinutes,
      shortestDurationMinutes,
      longestDurationMinutes,
      untaggedCount,
      taggedCount,
      conversion,
      salespersonConversion,
      hourlyChartData,
      last7HourlyAvg,
      last7ActiveDays,
      durationDistribution,
      purposeDistribution,
      sectionCounts,
      sectionOccupancy,
      unattendedWaitingCount,
      waitingBreachCount,
      activeBreachCount,
      breachVisitors,
      avgWaitingSeconds,
      avgWaitingFormatted,
      longestWaitingSeconds,
      slaCompliancePct,
      currentlyWaitingVisitors,
    };
  }, [visitors, attendance, sectionCounts, sectionOccupancy, waitingConfig, lastSyncedFootfall, taggingConfig.purposes, purposeColorMap]);

  // Live today metrics (never affected by dashboard/page period filters)
  const metrics = useMemo(
    () => getMetricsForPeriod('today'),
    [getMetricsForPeriod],
  );

  const filterVisitorsByScope = (
    period: DateFilterOption = 'today',
    customRange: { start: string; end: string } = { start: '', end: '' },
  ) => {
    const todayStr = istDateStr(0);
    if (period === 'today') return visitors.filter((v) => !v.date || v.date === todayStr);
    if (period === 'yesterday') {
      const yStr = istDateStr(-1);
      return visitors.filter((v) => v.date === yStr);
    }
    if (period === 'last7' || period === 'last30') {
      const startStr = istDateStr(period === 'last7' ? -6 : -29);
      return visitors.filter((v) => !!v.date && v.date >= startStr && v.date <= todayStr);
    }
    if (period === 'custom') {
      const { start, end } = customRange;
      if (!start && !end) return [];
      return visitors.filter((v) => !!v.date && (!start || v.date >= start) && (!end || v.date <= end));
    }
    return visitors;
  };

  const getPeriodFileSlug = (
    period: DateFilterOption = 'today',
    customRange: { start: string; end: string } = { start: '', end: '' },
  ): string => {
    if (period === 'yesterday') return `Yesterday_${istDateStr(-1)}`;
    if (period === 'last7') return `Last7Days_${istDateStr(-6)}_to_${istDateStr(0)}`;
    if (period === 'last30') return `Last30Days_${istDateStr(-29)}_to_${istDateStr(0)}`;
    if (period === 'custom' && (customRange.start || customRange.end)) {
      return `${customRange.start || 'start'}_to_${customRange.end || istDateStr(0)}`;
    }
    return `Today_${istDateStr(0)}`;
  };

  // Export functions
  const exportVisitorsCSV = async (
    period: DateFilterOption = 'today',
    customRange: { start: string; end: string } = { start: '', end: '' },
  ): Promise<{ totalVisitors: number; savedImages: number; failedImages: number }> => {
    const slaMinutes = waitingConfig?.slaCutoffMinutes || 15;
    const scopedVisitors = filterVisitorsByScope(period, customRange);
    const slug = getPeriodFileSlug(period, customRange);
    return exportVisitorsExcel({
      visitors: scopedVisitors,
      filename: `Showroom_Visitors_${slug}.xlsx`,
      slaMinutes,
      isBookingPurpose,
    });
  };

  const exportAttendanceCSV = (attendanceRows?: AttendanceRecord[], periodLabel?: string) => {
    const headers = [
      'Employee ID',
      'Name',
      'Role',
      'Department',
      'Date',
      'Check-in Time',
      'Check-out Time',
      'Status',
      'Late (Mins)',
      'Work Hours',
      'Method',
    ];

    const rows = (attendanceRows ?? attendance).map((a) => [
      a.employeeId,
      a.employeeName,
      a.role,
      a.department,
      a.date,
      a.checkInTime || 'N/A',
      a.checkOutTime || 'On Duty',
      a.status,
      a.lateMinutes ?? 0,
      a.workHours,
      a.method,
    ]);

    const slug = periodLabel || istDateStr(0);
    downloadCsv(`Showroom_Attendance_${slug}.csv`, headers, rows);
  };

  return (
    <ShowroomContext.Provider
      value={{
        visitors,
        tagVisitor,
        addNewVisitor,
        checkoutVisitor,
        undoVisitorExit,
        confirmVisitorExit,
        mergeVisitors,
        refreshVisitors,
        ensureVisitorHistoryFrom,
        clearAllVisitors,
        clearVisitorsForDay,
        deleteVisitor,
        markVisitorAsEmployee,
        employees,
        attendance,
        fetchAttendanceForRange,
        addEmployee,
        updateEmployee,
        addEmployeePhotos,
        refreshEmployees,
        markAttendance,
        reviewEntry,
        quickCheckInEmployee,
        quickCheckOutEmployee,
        storeHours,
        updateStoreHours,
        isStoreCurrentlyOpen,
        showroomSettings,
        updateShowroomSettings,
        waitingConfig,
        updateWaitingConfig,
        taggingConfig,
        updateTaggingConfig,
        activePurposes,
        purposeColorMap,
        isLiveSimulationActive,
        toggleLiveSimulation,
        lastSimulatedEvent,
        metrics,
        getMetricsForPeriod,
        lastSyncedFootfall,
        sectionCounts,
        sectionOccupancy,
        staffDepartmentDwell,
        departments,
        refreshDepartments,
        exportVisitorsCSV,
        exportAttendanceCSV,
      }}
    >
      {children}
    </ShowroomContext.Provider>
  );
};

export const useShowroom = () => {
  const context = useContext(ShowroomContext);
  if (!context) {
    throw new Error('useShowroom must be used within a ShowroomProvider');
  }
  return context;
};
