export type Parity = "even" | "odd";

export type WeekType = "all" | "even" | "odd";

export type TransportMode = "DIRECT" | "PULL_RELAY" | "POOYA_RELAY";

export function usesRelay(mode: TransportMode, module: string): boolean {
  return mode === "PULL_RELAY" || (mode === "POOYA_RELAY" && module.startsWith("pooya_"));
}

export type BotState = "ACTIVE" | "PAUSED";

export type CircuitState = "CLOSED" | "OPEN";

export type SessionScope = "pooya" | "vu" | "oauth";

export type SubmissionStatus = "submitted" | "draft" | "new" | "unknown";

export type ModuleName =
  | "vu"
  | "pooyaFood"
  | "pooyaSchedule"
  | "pooyaGrades"
  | "pooyaAttendance";

export type EnabledModules = Record<ModuleName, boolean>;

export interface AdminPendingAction {
  type: string;
  expiresAt: number;
  meta?: Record<string, string>;
}

export interface BotSettings {
  botState: BotState;
  transportMode: TransportMode;
  circuitState: CircuitState;
  circuitOpenedAt: number | null;
  circuitReason: string | null;
  consecutiveAuthFailures: number;
  consecutiveParseMismatches: number;
  examMode: boolean;
  vuIntervalMinutes: number;
  quietHoursStart: string | null;
  quietHoursEnd: string | null;
  timezone: string;
  classReminderMinutes: number | null;
  morningBriefTime: string;
  nightBriefTime: string;
  tuesdayFoodRemindTime: string;
  wednesdayFoodRemindTime: string;
  preLunchRemindTime: string | null;
  weeklyScheduleDay: number;
  weeklyScheduleTime: string;
  deadlineStagesHours: number[];
  absenceWarningThreshold: number;
  relayOfflineAlertHours: number;
  foodAutoRemind: boolean;
  parityOverride: Parity | null;
  enabledModules: EnabledModules;
  pooyaFoodMenuUrl: string | null;
  pooyaFoodReserveUrl: string | null;
  pooyaAttendanceUrl: string | null;
  adminPendingAction: AdminPendingAction | null;
  gradesInitialized: boolean;
  attendanceInitialized: boolean;
  foodInitialized: boolean;
  foodExpiredOn: string | null;
  scheduleInitialized: boolean;
}

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expiresAt?: number | null;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

export interface ParityRef {
  parity: Parity;
  weekStartIso: string;
}

export interface PooyaTermInfo {
  currentParity: Parity | null;
  parityWeekStartIso: string | null;
  eduYear: string | null;
  semester: string | null;
  updatedAt: number;
}

export interface ScheduleSlot {
  id: string;
  pooyaKey: string;
  courseName: string;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  room: string | null;
  locationFull: string | null;
  weekType: WeekType;
  teacher: string | null;
}

export interface PooyaScheduleSnapshot {
  term: PooyaTermInfo | null;
  slots: ScheduleSlot[];
  fetchedAt: number;
}

export interface PooyaGradeItem {
  itemKey: string;
  courseName: string;
  instructor: string | null;
  title: string;
  category: string | null;
  maxGrade: string | null;
  gradeValue: string | null;
  rowHash: string;
  updatedAt: number;
}

export interface FoodMenuItem {
  name: string;
  price?: string | null;
  mealType?: string | null;
  selfName?: string | null;
  extra?: string | null;
}

export interface FoodMenuDay {
  jalaliDate: string;
  dayName: string | null;
  selfName: string;
  mealType: string;
  items: FoodMenuItem[];
  updatedAt: number;
}

export interface FoodReservationDay {
  jalaliDate: string;
  selfName: string;
  mealType: string;
  foodName: string;
  status: string;
  updatedAt: number;
}

export interface AttendanceSessionDetail {
  date?: string | null;
  status: string;
  note?: string | null;
}

export interface AttendanceCourseRecord {
  courseCode: string;
  courseName: string;
  totalSessions: number;
  absencesCount: number;
  details: AttendanceSessionDetail[];
  rowHash: string;
  updatedAt: number;
}

export interface VuCourseSummary {
  courseId: string;
  url: string;
  title: string;
  isMuted: boolean;
  initialized: boolean;
  lastCheckedAt: number | null;
}

export interface VuItemRecord {
  cmid: string;
  courseId: string;
  moduleType: string;
  title: string;
  url: string;
  opensAt: number | null;
  dueAt: number | null;
  submissionStatus: SubmissionStatus;
  /** Missing until an assignment index has been observed; "" means ungraded. */
  gradeHash?: string;
  contentHash: string;
  firstSeenAt: number;
  updatedAt: number;
}

export interface VuActionEvent {
  type: "new_item" | "updated_item" | "deadline_reminder" | "submission_changed";
  courseId: string;
  courseTitle: string;
  item: VuItemRecord;
  previousStatus?: SubmissionStatus;
  reminderWindow?: string;
}

export interface PortalJob {
  jobKey: string;
  module: string;
  targetId: string | null;
  nextRunAt: number;
  lastRunAt: number | null;
  lastStatus: string | null;
  consecutiveFailures: number;
}

export interface PendingAlert {
  dedupKey: string;
  category: string;
  text: string;
  urgent?: boolean;
  parseMode?: "HTML" | "MarkdownV2";
  createdAt: number;
}

export interface RelayState {
  lastHeartbeatAt: number | null;
  status: "ONLINE" | "OFFLINE" | "UNKNOWN";
  offlineAlertSentAt: number | null;
}

export interface RelayResultPayload {
  accountVersion?: string;
  deviceId?: string;
  jobKey: string;
  module: string;
  targetId?: string | null;
  ok: boolean;
  fetchedAt: number;
  data?: unknown;
  error?: string;
  sessionExpired?: boolean;
  cookies?: Partial<Record<SessionScope, StoredCookie[]>>;
}

export type LogCategory = "settings" | "sync" | "account" | "system";

export interface RuntimeLogRow {
  category: LogCategory;
  id: number;
  level: string;
  module: string;
  message: string;
  metaJson: string | null;
  createdAt: number;
}
