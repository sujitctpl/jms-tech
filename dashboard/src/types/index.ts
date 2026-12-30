export type UserRole = 'superadmin' | 'admin' | 'owner' | 'manager' | 'employee';

export type AdminPermission =
  | 'tag_visitors'
  | 'delete_visitors'
  | 'manage_employees'
  | 'override_attendance'
  | 'export_reports'
  | 'manage_cameras_zones'
  | 'manage_store_settings';

export type AdminPermissionsMap = Partial<Record<AdminPermission, boolean>>;

export const ADMIN_PERMISSION_DEFS: Array<{ key: AdminPermission; label: string; description: string }> = [
  { key: 'tag_visitors', label: 'Tag & Quick-Add Visitors', description: 'Tag visit purpose, outcome, salesperson, and add walk-ins' },
  { key: 'delete_visitors', label: 'Delete Visitors & Clear Data', description: 'Delete individual visitors or clear a day’s visitor records' },
  { key: 'manage_employees', label: 'Manage Employees', description: 'Add, edit, or delete employees and upload face photos' },
  { key: 'override_attendance', label: 'Override Attendance', description: 'Edit check-in/out times or approve Entry Not Captured punches' },
  { key: 'export_reports', label: 'Export Reports', description: 'Download Excel and CSV visitor/attendance reports' },
  { key: 'manage_cameras_zones', label: 'Cameras & Zones', description: 'Edit RTSP camera URLs, entry lines, exclusion zones, and departments' },
  { key: 'manage_store_settings', label: 'Store & Tagging Settings', description: 'Change showroom hours, waiting-time SLA, and tagging categories' },
];

export interface User {
  id: string;
  name: string;
  email: string;
  showroomName: string;
  role: UserRole;
  permissions?: AdminPermissionsMap;
  token?: string;
  passwordHash?: string;
  avatarUrl?: string;
  createdAt: string;
}

export type VisitPurpose = string;

export interface VisitPurposeOption {
  id: string;
  label: string;
  color: string;
  isActive: boolean;
  /** Sales prospect: counts toward walk-in to booking conversion. Unset = inferred from the label. */
  isSales?: boolean | null;
}

/** Sales result of a visit, recorded by staff when tagging. */
export type VisitOutcome = 'Booked' | 'Follow-up' | 'Not interested';
export const VISIT_OUTCOMES: VisitOutcome[] = ['Booked', 'Follow-up', 'Not interested'];

/** A store type the user created, with its own visit-purpose categories. */
export interface StoreProfile {
  id: string;
  name: string;
  purposes: VisitPurposeOption[];
}

export interface VisitorTaggingConfig {
  /** Id of the active store profile. */
  presetId: string;
  /** User-created store types; `purposes` mirrors the active one. */
  storeProfiles: StoreProfile[];
  purposes: VisitPurposeOption[];
  staffFieldLabel: string;
  notesFieldLabel: string;
  notesPlaceholder: string;
  requireManualPurpose: boolean;
}

export type TaggingStatus = 'Tagged' | 'Untagged';

export interface VisitLogEntry {
  entryTime: string; // e.g. "10:01:00 AM"
  exitTime: string | null; // null while still inside
  entryImage?: string | null; // snapshot taken at this entry
  exitImage?: string | null; // snapshot taken at this exit
}

export interface VisitorRecord {
  id: string;
  visitorId: string;
  avatarUrl?: string; // AI Detected face crop / camera snapshot
  exitAvatarUrl?: string; // AI Detected departure crop snapshot
  firstSeenTime: string; // ISO string or time string
  lastSeenTime: string | null; // null if currently in showroom
  exitTime: string | null;
  visitPurpose: VisitPurpose | null;
  visitOutcome?: VisitOutcome | null;
  assignedSalesperson: string | null;
  durationMinutes: number; // calculated from entry to exit, or ongoing duration
  /** System notes: appearance tag, "Tracker #N" tokens, exit-match evidence. Machine-written, read-only. */
  notes: string;
  /** Notes typed by staff in the tag / walk-in form. */
  staffNotes?: string | null;
  /** Customer contact typed by staff, for lead follow-up. */
  customerName?: string | null;
  customerPhone?: string | null;
  taggingStatus: TaggingStatus;
  date: string; // YYYY-MM-DD
  genderEstimated?: 'Male' | 'Female' | 'Unspecified';
  ageGroupEstimated?: '18-25' | '26-35' | '36-50' | '50+';
  zoneEntered?: string;
  confidenceScore?: number;
  exitMatchConfidence?: number;
  cameraSource?: string;
  zoneDwell?: Record<string, string>; // e.g. { "Sales Section": "8 mins", "Main Showroom": "2 mins" }
  waitingSeconds?: number;
  isWaiting?: boolean;
  waitingBreach?: boolean;
  waitingFormatted?: string;
  visitLog?: VisitLogEntry[]; // entry/exit pairs; more than one when the visitor left and re-entered
  latestEntryAt?: string | null; // ISO time of the most recent entry (re-entry or first entry)
}

export type AttendanceStatus = 'Present' | 'Absent' | 'Late' | 'On Leave' | 'Entry Not Captured';

export interface Employee {
  id: string;
  name: string;
  role: string;
  department: 'Sales' | 'Service' | 'Finance & Insurance' | 'Customer Relations' | 'Accessories & Spares';
  phone: string;
  email: string;
  avatarUrl: string;
  photoUrls?: string[];
  facePhotosCount?: number;
}

export interface AttendanceRecord {
  id: string;
  employeeId: string;
  employeeName: string;
  role: string;
  department: string;
  avatarUrl?: string;
  facePhotosCount?: number;
  date: string;
  checkInTime: string | null;
  checkOutTime: string | null;
  checkInImageUrl?: string | null;
  checkOutImageUrl?: string | null;
  /** First camera sighting when no entry-line crossing was captured (status 'Entry Not Captured'). */
  firstSeenTime?: string | null;
  /** ISO timestamp of the first sighting (for validating an owner-entered entry time). */
  firstSeenAt?: string | null;
  firstSeenImageUrl?: string | null;
  /** True when the employee was seen inside before their recorded check-in. */
  seenBeforeCheckIn?: boolean;
  /** Every in/out pair for the day; null = not recorded (shown as MISSING for exits). */
  segments?: {
    checkIn: string | null;
    checkOut: string | null;
    checkInImageUrl?: string | null;
    checkOutImageUrl?: string | null;
  }[];
  status: AttendanceStatus;
  lateMinutes?: number;
  workHours: number;
  method: 'Biometric' | 'CCTV AI Check-in' | 'Manual Override' | 'Owner-confirmed sighting' | 'CCTV sighting (no entry)';
}

export interface StoreHoursConfig {
  openingTime: string; // "09:30" (24h format)
  closingTime: string; // "20:30" (24h format)
  timezone: string;
  isOpenSunday: boolean;
  openDays?: number[]; // 0 (Sun) - 6 (Sat)
  notes: string;
  actualFirstEntryToday: string | null;
  actualLastExitToday: string | null;
}

export type DateFilterOption = 'today' | 'yesterday' | 'last7' | 'last30' | 'custom';

export interface DateRangeFilter {
  option: DateFilterOption;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
}

export interface HourlyFootfall {
  hour: string; // "09:00", "10:00", etc.
  visitors: number;
  testRides: number;
  deliveries: number;
  salesVisitors: number;
  booked: number;
}

export interface DurationDistribution {
  range: string;
  count: number;
  percentage: number;
  avgConversion: number; // % of sales visitors in this bucket who booked
}

export interface ConversionStats {
  salesVisitors: number; // tagged with a sales purpose
  booked: number; // sales visitors whose outcome is Booked
  followUp: number;
  notInterested: number;
  outcomeMissing: number; // sales visitors tagged without an outcome
  conversionPct: number; // booked / salesVisitors
  taggingCoveragePct: number; // tagged / all walk-ins
}

export interface SalespersonConversion {
  name: string;
  handled: number; // sales visitors assigned to this person
  booked: number;
  conversionPct: number;
}

export interface PurposeDistribution {
  purpose: VisitPurpose;
  count: number;
  percentage: number;
  color: string;
}

export interface WaitingTimeConfig {
  slaCutoffMinutes: number; // default: 15
  warningThresholdMinutes: number; // default: 5
  staffProximityMeters: number; // default: 2.2
  soundAlertEnabled: boolean; // default: true
  excludeDepartmentZones: boolean; // default: true
}

export interface ShowroomSettings {
  showroomName: string;
  brandDealership: string; // "Honda 2-Wheelers", "Hero MotoCorp", "TVS Motors", "Royal Enfield"
  address: string;
  phone: string;
  email: string;
  cameraStreams: {
    id: string;
    name: string;
    rtspUrl: string;
    zone: string;
    status: 'online' | 'degraded' | 'offline';
    fps: number;
  }[];
  cctvAiEnabled: boolean;
  privacyComplianceEnabled: boolean;
  autoTaggingAssistance: boolean;
  waitingConfig?: WaitingTimeConfig;
  taggingConfig?: VisitorTaggingConfig;
}
