import { stageAlerts } from "./outbox";
import type {
  PendingAlert,
  AttendanceCourseRecord,
  AttendanceSessionDetail,
  FoodMenuDay,
  FoodMenuItem,
  FoodReservationDay,
  Parity,
  PooyaGradeItem,
  PooyaTermInfo,
  ScheduleSlot,
  SubmissionStatus,
  VuCourseSummary,
  VuItemRecord,
  WeekType,
} from "../types/domain";

interface VuCourseRow {
  course_id: string;
  url: string;
  title: string;
  is_muted: number;
  initialized: number;
  last_checked_at: number | null;
}

interface VuItemRow {
  cmid: string;
  course_id: string;
  module_type: string;
  title: string;
  url: string;
  opens_at: number | null;
  due_at: number | null;
  submission_status: string;
  grade_hash?: string | null;
  content_hash: string;
  first_seen_at: number;
  updated_at: number;
}

interface VuDeadlineRow extends VuItemRow {
  course_title: string;
}

interface PooyaTermRow {
  current_parity: string | null;
  parity_week_start_iso: string | null;
  edu_year: string | null;
  semester: string | null;
  updated_at: number;
}

interface PooyaScheduleRow {
  id: string;
  pooya_key: string;
  course_name: string;
  day_of_week: number;
  start_time: string;
  end_time: string;
  room: string | null;
  location_full: string | null;
  week_type: string;
  teacher: string | null;
}

interface PooyaFoodMenuRow {
  jalali_date: string;
  day_name: string | null;
  self_name: string;
  meal_type: string;
  items_json: string;
  updated_at: number;
}

interface PooyaFoodReservationRow {
  jalali_date: string;
  self_name: string;
  meal_type: string;
  food_name: string;
  status: string;
  updated_at: number;
}

interface PooyaGradeRow {
  item_key: string;
  course_name: string;
  instructor: string | null;
  title: string;
  category: string | null;
  max_grade: string | null;
  grade_value: string | null;
  row_hash: string;
  updated_at: number;
}

interface PooyaAttendanceRow {
  course_code: string;
  course_name: string;
  total_sessions: number;
  absences_count: number;
  details_json: string;
  row_hash: string;
  updated_at: number;
}

function parseJsonArray<T>(raw: string): T[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function normalizeParity(raw: string | null): Parity | null {
  return raw === "even" || raw === "odd" ? raw : null;
}

function normalizeWeekType(raw: string): WeekType {
  return raw === "all" || raw === "even" || raw === "odd" ? raw : "all";
}

function normalizeSubmissionStatus(raw: string): SubmissionStatus {
  if (raw === "submitted" || raw === "draft" || raw === "new" || raw === "unknown") {
    return raw;
  }
  return "unknown";
}

function mapVuCourse(row: VuCourseRow): VuCourseSummary {
  return {
    courseId: row.course_id,
    url: row.url,
    title: row.title,
    isMuted: row.is_muted !== 0,
    initialized: row.initialized !== 0,
    lastCheckedAt: row.last_checked_at,
  };
}

function mapVuItem(row: VuItemRow): VuItemRecord {
  return {
    cmid: row.cmid,
    courseId: row.course_id,
    moduleType: row.module_type,
    title: row.title,
    url: row.url,
    opensAt: row.opens_at,
    dueAt: row.due_at,
    submissionStatus: normalizeSubmissionStatus(row.submission_status),
    ...(row.grade_hash != null && { gradeHash: row.grade_hash }),
    contentHash: row.content_hash,
    firstSeenAt: row.first_seen_at,
    updatedAt: row.updated_at,
  };
}

function mapFoodReservation(row: PooyaFoodReservationRow): FoodReservationDay {
  return {
    jalaliDate: row.jalali_date,
    selfName: row.self_name,
    mealType: row.meal_type,
    foodName: row.food_name,
    status: row.status,
    updatedAt: row.updated_at,
  };
}

/**
 * Typed D1 repository for VU courses/items and Pooya domain snapshots
 * (term state, weekly schedule, food menu/reservations, grades, attendance).
 */
export class SnapshotRepository {
  constructor(private readonly db: D1Database) {}

  async listVuCourses(includeMuted = true): Promise<VuCourseSummary[]> {
    const res = await this.db
      .prepare(
        `SELECT course_id, url, title, is_muted, initialized, last_checked_at
         FROM vu_courses
         WHERE (? = 1 OR is_muted = 0)
         ORDER BY title ASC, course_id ASC`,
      )
      .bind(includeMuted ? 1 : 0)
      .all<VuCourseRow>();
    return res.results.map(mapVuCourse);
  }

  async upsertVuCourse(course: VuCourseSummary): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO vu_courses (course_id, url, title, is_muted, initialized, last_checked_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(course_id) DO UPDATE SET
           url = excluded.url,
           title = excluded.title,
           is_muted = excluded.is_muted,
           initialized = excluded.initialized,
           last_checked_at = excluded.last_checked_at`,
      )
      .bind(
        course.courseId,
        course.url,
        course.title,
        course.isMuted ? 1 : 0,
        course.initialized ? 1 : 0,
        course.lastCheckedAt,
      )
      .run();
  }

  async setVuCourseMuted(courseId: string, isMuted: boolean): Promise<void> {
    await this.db
      .prepare("UPDATE vu_courses SET is_muted = ? WHERE course_id = ?")
      .bind(isMuted ? 1 : 0, courseId)
      .run();
  }

  async markVuCourseChecked(
    courseId: string,
    initialized: boolean,
    nowMs: number,
  ): Promise<void> {
    await this.db
      .prepare("UPDATE vu_courses SET initialized = ?, last_checked_at = ? WHERE course_id = ?")
      .bind(initialized ? 1 : 0, nowMs, courseId)
      .run();
  }

  async listVuItemsByCourse(courseId: string): Promise<VuItemRecord[]> {
    const res = await this.db
      .prepare(
        `SELECT cmid, course_id, module_type, title, url, opens_at, due_at,
                submission_status, grade_hash, content_hash, first_seen_at, updated_at
         FROM vu_items
         WHERE course_id = ?
         ORDER BY CASE WHEN due_at IS NULL THEN 1 ELSE 0 END ASC,
                  due_at ASC, first_seen_at ASC, cmid ASC`,
      )
      .bind(courseId)
      .all<VuItemRow>();

    return res.results.map(mapVuItem);
  }

  async listUpcomingVuDeadlines(
    fromMs: number,
    includeMuted = false,
  ): Promise<Array<VuItemRecord & { courseTitle: string }>> {
    const res = await this.db
      .prepare(
        `SELECT i.cmid, i.course_id, i.module_type, i.title, i.url, i.opens_at, i.due_at,
                i.submission_status, i.content_hash, i.first_seen_at, i.updated_at,
                c.title AS course_title
         FROM vu_items i
         INNER JOIN vu_courses c ON c.course_id = i.course_id
         WHERE i.due_at IS NOT NULL
           AND i.due_at >= ?
           AND (? = 1 OR c.is_muted = 0)
         ORDER BY i.due_at ASC, i.cmid ASC`,
      )
      .bind(fromMs, includeMuted ? 1 : 0)
      .all<VuDeadlineRow>();

    return res.results.map((row) => ({
      ...mapVuItem(row),
      courseTitle: row.course_title,
    }));
  }

  async listUpcomingVuQuizOpenings(
    fromMs: number,
    throughMs: number,
  ): Promise<Array<VuItemRecord & { courseTitle: string }>> {
    const rows = await this.db
      .prepare(
        `SELECT i.cmid, i.course_id, i.module_type, i.title, i.url, i.opens_at, i.due_at,
                i.submission_status, i.content_hash, i.first_seen_at, i.updated_at,
                c.title AS course_title
         FROM vu_items i JOIN vu_courses c ON c.course_id = i.course_id
         WHERE c.is_muted = 0 AND i.module_type = 'quiz' AND i.submission_status <> 'submitted'
           AND i.opens_at > ? AND i.opens_at <= ?
           AND (i.due_at IS NULL OR i.due_at > i.opens_at)
         ORDER BY i.opens_at ASC, i.cmid ASC`,
      )
      .bind(fromMs, throughMs)
      .all<VuDeadlineRow>();
    return rows.results.map((row) => ({ ...mapVuItem(row), courseTitle: row.course_title }));
  }

  async upsertVuItems(items: VuItemRecord[], alerts: PendingAlert[] = []): Promise<void> {
    if (items.length === 0) {
      return;
    }

    const statements = items.map((item) =>
      this.db
        .prepare(
          `INSERT INTO vu_items (
             cmid, course_id, module_type, title, url,
             opens_at, due_at, submission_status, grade_hash, content_hash,
             first_seen_at, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(cmid) DO UPDATE SET
             course_id = excluded.course_id,
             module_type = excluded.module_type,
             title = excluded.title,
             url = excluded.url,
             opens_at = excluded.opens_at,
             due_at = excluded.due_at,
             submission_status = excluded.submission_status,
             grade_hash = COALESCE(excluded.grade_hash, vu_items.grade_hash),
             content_hash = excluded.content_hash,
             updated_at = excluded.updated_at`,
        )
        .bind(
          item.cmid,
          item.courseId,
          item.moduleType,
          item.title,
          item.url,
          item.opensAt,
          item.dueAt,
          item.submissionStatus,
          item.gradeHash ?? null,
          item.contentHash,
          item.firstSeenAt,
          item.updatedAt,
        ),
    );

    await this.db.batch([...stageAlerts(this.db, alerts, items[0]!.courseId), ...statements]);
  }

  async getPooyaTermState(): Promise<PooyaTermInfo | null> {
    const row = await this.db
      .prepare(
        `SELECT current_parity, parity_week_start_iso, edu_year, semester, updated_at
         FROM pooya_term_state
         WHERE id = 1`,
      )
      .first<PooyaTermRow>();

    if (!row) {
      return null;
    }

    return {
      currentParity: normalizeParity(row.current_parity),
      parityWeekStartIso: row.parity_week_start_iso,
      eduYear: row.edu_year,
      semester: row.semester,
      updatedAt: row.updated_at,
    };
  }

  async savePooyaTermState(term: PooyaTermInfo): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO pooya_term_state (
           id, current_parity, parity_week_start_iso, edu_year, semester, updated_at
         )
         VALUES (1, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           current_parity = excluded.current_parity,
           parity_week_start_iso = excluded.parity_week_start_iso,
           edu_year = excluded.edu_year,
           semester = excluded.semester,
           updated_at = excluded.updated_at`,
      )
      .bind(
        term.currentParity,
        term.parityWeekStartIso,
        term.eduYear,
        term.semester,
        term.updatedAt,
      )
      .run();
  }

  async listPooyaSchedule(): Promise<ScheduleSlot[]> {
    const res = await this.db
      .prepare(
        `SELECT id, pooya_key, course_name, day_of_week, start_time, end_time,
                room, location_full, week_type, teacher
         FROM pooya_schedule
         ORDER BY day_of_week ASC, start_time ASC, id ASC`,
      )
      .all<PooyaScheduleRow>();

    return res.results.map((row) => ({
      id: row.id,
      pooyaKey: row.pooya_key,
      courseName: row.course_name,
      dayOfWeek: row.day_of_week,
      startTime: row.start_time,
      endTime: row.end_time,
      room: row.room,
      locationFull: row.location_full,
      weekType: normalizeWeekType(row.week_type),
      teacher: row.teacher,
    }));
  }

  async replacePooyaSchedule(slots: ScheduleSlot[], alerts: PendingAlert[] = []): Promise<void> {
    const deleteStmt = this.db.prepare("DELETE FROM pooya_schedule");
    const insertStmts = slots.map((slot) =>
      this.db
        .prepare(
          `INSERT INTO pooya_schedule (
             id, pooya_key, course_name, day_of_week, start_time, end_time,
             room, location_full, week_type, teacher
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          slot.id,
          slot.pooyaKey,
          slot.courseName,
          slot.dayOfWeek,
          slot.startTime,
          slot.endTime,
          slot.room,
          slot.locationFull,
          slot.weekType,
          slot.teacher,
        ),
    );

    await this.db.batch([...stageAlerts(this.db, alerts), deleteStmt, ...insertStmts]);
  }

  async listFoodMenu(fromJalaliDate?: string): Promise<FoodMenuDay[]> {
    const stmt =
      fromJalaliDate !== undefined
        ? this.db
            .prepare(
              `SELECT jalali_date, day_name, self_name, meal_type, items_json, updated_at
               FROM pooya_food_menu
               WHERE jalali_date >= ?
               ORDER BY jalali_date ASC`,
            )
            .bind(fromJalaliDate)
        : this.db.prepare(
            `SELECT jalali_date, day_name, self_name, meal_type, items_json, updated_at
             FROM pooya_food_menu
             ORDER BY jalali_date ASC`,
          );

    const res = await stmt.all<PooyaFoodMenuRow>();
    return res.results.map((row) => ({
      jalaliDate: row.jalali_date,
      dayName: row.day_name,
      selfName: row.self_name,
      mealType: row.meal_type,
      items: parseJsonArray<FoodMenuItem>(row.items_json),
      updatedAt: row.updated_at,
    }));
  }

  async upsertFoodMenu(days: FoodMenuDay[], alerts: PendingAlert[] = []): Promise<void> {
    if (days.length === 0) {
      return;
    }

    const statements = days.map((day) =>
      this.db
        .prepare(
          `INSERT INTO pooya_food_menu (
             jalali_date, day_name, self_name, meal_type, items_json, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(jalali_date) DO UPDATE SET
             day_name = excluded.day_name,
             self_name = excluded.self_name,
             meal_type = excluded.meal_type,
             items_json = excluded.items_json,
             updated_at = excluded.updated_at`,
        )
        .bind(
          day.jalaliDate,
          day.dayName,
          day.selfName,
          day.mealType,
          JSON.stringify(day.items),
          day.updatedAt,
        ),
    );

    await this.db.batch([...stageAlerts(this.db, alerts), ...statements]);
  }

  async listFoodReservations(fromJalaliDate?: string): Promise<FoodReservationDay[]> {
    const stmt =
      fromJalaliDate !== undefined
        ? this.db
            .prepare(
              `SELECT jalali_date, self_name, meal_type, food_name, status, updated_at
               FROM pooya_food_reservations
               WHERE jalali_date >= ?
               ORDER BY jalali_date ASC`,
            )
            .bind(fromJalaliDate)
        : this.db.prepare(
            `SELECT jalali_date, self_name, meal_type, food_name, status, updated_at
             FROM pooya_food_reservations
             ORDER BY jalali_date ASC`,
          );

    const res = await stmt.all<PooyaFoodReservationRow>();
    return res.results.map(mapFoodReservation);
  }

  async getFoodReservationByDate(jalaliDate: string): Promise<FoodReservationDay | null> {
    const row = await this.db
      .prepare(
        `SELECT jalali_date, self_name, meal_type, food_name, status, updated_at
         FROM pooya_food_reservations
         WHERE jalali_date = ?`,
      )
      .bind(jalaliDate)
      .first<PooyaFoodReservationRow>();

    return row ? mapFoodReservation(row) : null;
  }

  async upsertFoodReservations(days: FoodReservationDay[]): Promise<void> {
    if (days.length === 0) {
      return;
    }

    const statements = days.map((day) =>
      this.db
        .prepare(
          `INSERT INTO pooya_food_reservations (
             jalali_date, self_name, meal_type, food_name, status, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(jalali_date) DO UPDATE SET
             self_name = excluded.self_name,
             meal_type = excluded.meal_type,
             food_name = excluded.food_name,
             status = excluded.status,
             updated_at = excluded.updated_at`,
        )
        .bind(
          day.jalaliDate,
          day.selfName,
          day.mealType,
          day.foodName,
          day.status,
          day.updatedAt,
        ),
    );

    await this.db.batch(statements);
  }

  async replaceFoodReservationsFrom(
    fromJalaliDate: string,
    days: FoodReservationDay[],
  ): Promise<void> {
    const deleteStmt = this.db
      .prepare("DELETE FROM pooya_food_reservations WHERE jalali_date >= ?")
      .bind(fromJalaliDate);

    const upsertStmts = days.map((day) =>
      this.db
        .prepare(
          `INSERT INTO pooya_food_reservations (
             jalali_date, self_name, meal_type, food_name, status, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(jalali_date) DO UPDATE SET
             self_name = excluded.self_name,
             meal_type = excluded.meal_type,
             food_name = excluded.food_name,
             status = excluded.status,
             updated_at = excluded.updated_at`,
        )
        .bind(
          day.jalaliDate,
          day.selfName,
          day.mealType,
          day.foodName,
          day.status,
          day.updatedAt,
        ),
    );

    await this.db.batch([deleteStmt, ...upsertStmts]);
  }

  async listPooyaGrades(): Promise<PooyaGradeItem[]> {
    const res = await this.db
      .prepare(
        `SELECT item_key, course_name, instructor, title, category,
                max_grade, grade_value, row_hash, updated_at
         FROM pooya_grades
         ORDER BY course_name ASC, item_key ASC`,
      )
      .all<PooyaGradeRow>();

    return res.results.map((row) => ({
      itemKey: row.item_key,
      courseName: row.course_name,
      instructor: row.instructor,
      title: row.title,
      category: row.category,
      maxGrade: row.max_grade,
      gradeValue: row.grade_value,
      rowHash: row.row_hash,
      updatedAt: row.updated_at,
    }));
  }

  async upsertPooyaGrades(items: PooyaGradeItem[], alerts: PendingAlert[] = []): Promise<void> {
    if (items.length === 0) {
      return;
    }

    const statements = items.map((item) =>
      this.db
        .prepare(
          `INSERT INTO pooya_grades (
             item_key, course_name, instructor, title, category,
             max_grade, grade_value, row_hash, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(item_key) DO UPDATE SET
             course_name = excluded.course_name,
             instructor = excluded.instructor,
             title = excluded.title,
             category = excluded.category,
             max_grade = excluded.max_grade,
             grade_value = excluded.grade_value,
             row_hash = excluded.row_hash,
             updated_at = excluded.updated_at`,
        )
        .bind(
          item.itemKey,
          item.courseName,
          item.instructor,
          item.title,
          item.category,
          item.maxGrade,
          item.gradeValue,
          item.rowHash,
          item.updatedAt,
        ),
    );

    await this.db.batch([...stageAlerts(this.db, alerts), ...statements]);
  }

  async listPooyaAttendance(): Promise<AttendanceCourseRecord[]> {
    const res = await this.db
      .prepare(
        `SELECT course_code, course_name, total_sessions, absences_count,
                details_json, row_hash, updated_at
         FROM pooya_attendance
         ORDER BY course_name ASC, course_code ASC`,
      )
      .all<PooyaAttendanceRow>();

    return res.results.map((row) => ({
      courseCode: row.course_code,
      courseName: row.course_name,
      totalSessions: row.total_sessions,
      absencesCount: row.absences_count,
      details: parseJsonArray<AttendanceSessionDetail>(row.details_json),
      rowHash: row.row_hash,
      updatedAt: row.updated_at,
    }));
  }

  async upsertPooyaAttendance(records: AttendanceCourseRecord[], alerts: PendingAlert[] = []): Promise<void> {
    if (records.length === 0) {
      return;
    }

    const statements = records.map((rec) =>
      this.db
        .prepare(
          `INSERT INTO pooya_attendance (
             course_code, course_name, total_sessions, absences_count,
             details_json, row_hash, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(course_code) DO UPDATE SET
             course_name = excluded.course_name,
             total_sessions = excluded.total_sessions,
             absences_count = excluded.absences_count,
             details_json = excluded.details_json,
             row_hash = excluded.row_hash,
             updated_at = excluded.updated_at`,
        )
        .bind(
          rec.courseCode,
          rec.courseName,
          rec.totalSessions,
          rec.absencesCount,
          JSON.stringify(rec.details),
          rec.rowHash,
          rec.updatedAt,
        ),
    );

    await this.db.batch([...stageAlerts(this.db, alerts), ...statements]);
  }
}
