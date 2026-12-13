import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parsePersianDateTime } from "../../src/lib/jalali";
import { CookieJar } from "../../src/portal/cookie-jar";
import { isPortalError } from "../../src/portal/errors";
import { PortalHttpClient } from "../../src/portal/http";
import {
  fetchVuActionEvents,
  fetchVuActivityPage,
  fetchVuAssignIndex,
  fetchVuCoursePage,
  fetchVuCourses,
} from "../../src/portal/vu/client";
import { diffVuCourseItems } from "../../src/portal/vu/diff";
import {
  extractCmidFromUrl,
  parseVuActivityDates,
  parseVuAssignIndex,
  parseVuCourseActivities,
  parseVuDashboardCourseLinks,
  TRACKED_VU_MODULE_TYPES,
} from "../../src/portal/vu/parser";
import type { VuItemRecord } from "../../src/types/domain";

function loadFixture(name: string): string {
  return readFileSync(resolve(process.cwd(), "tests/fixtures", name), "utf8");
}

function makeHttp(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): PortalHttpClient {
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  };
  return new PortalHttpClient(new CookieJar(), { fetchImpl });
}

describe("VU parser", () => {
  it("excludes modtype_forum from TRACKED_VU_MODULE_TYPES", () => {
    expect(TRACKED_VU_MODULE_TYPES.has("forum")).toBe(false);
    expect(Array.from(TRACKED_VU_MODULE_TYPES).sort()).toEqual([
      "assign",
      "folder",
      "page",
      "quiz",
      "resource",
      "url",
    ]);
  });

  it("extracts cmid from Moodle view URLs", () => {
    expect(extractCmidFromUrl("https://vu.um.ac.ir/mod/assign/view.php?id=1003")).toBe("1003");
    expect(extractCmidFromUrl("/course/view.php?id=456&section=1")).toBe("456");
    expect(extractCmidFromUrl("https://vu.um.ac.ir/my/")).toBeNull();
  });

  it("parses tracked activities from vu-course.html and completely skips modtype_forum and modtype_label", () => {
    const html = loadFixture("vu-course.html");
    const courseUrl = "https://vu.um.ac.ir/course/view.php?id=456";
    const activities = parseVuCourseActivities(html, courseUrl);

    expect(activities.map((a) => `${a.moduleType}:${a.cmid}`)).toEqual([
      "resource:1001",
      "folder:1002",
      "assign:1003",
      "quiz:1004",
      "url:1005",
      "page:1008",
    ]);

    expect(activities.some((a) => a.moduleType === "forum" || a.url.includes("mod/forum"))).toBe(false);

    const pdf = activities[0]!;
    expect(pdf).toMatchObject({
      cmid: "1001",
      moduleType: "resource",
      title: "جزوه فصل اول (PDF)",
      url: "https://vu.um.ac.ir/mod/resource/view.php?id=1001",
      sectionName: "فصل اول: مفاهیم پایه",
      inlineDueAt: null,
      inlineOpensAt: null,
    });

    const assign = activities[2]!;
    expect(assign).toMatchObject({
      cmid: "1003",
      moduleType: "assign",
      title: "تمرین اول",
      url: "https://vu.um.ac.ir/mod/assign/view.php?id=1003",
      sectionName: "فصل اول: مفاهیم پایه",
      inlineOpensAt: parsePersianDateTime("شنبه ۱۸ آذر ۱۴۰۵، ۰۸:۰۰"),
      inlineDueAt: parsePersianDateTime("دوشنبه ۲۴ آذر ۱۴۰۵، ۲۳:۵۹"),
    });

    const quiz = activities[3]!;
    expect(quiz).toMatchObject({
      cmid: "1004",
      moduleType: "quiz",
      title: "آزمون میان‌ترم",
      inlineOpensAt: parsePersianDateTime("چهارشنبه ۲۶ آذر ۱۴۰۵، ۱۰:۰۰"),
      inlineDueAt: parsePersianDateTime("چهارشنبه ۲۶ آذر ۱۴۰۵، ۱۲:۰۰"),
    });
  });

  it("throws PortalError(PARSE_MISMATCH) on maintenance HTML or missing Moodle course container", () => {
    const maintenance = loadFixture("pooya-maintenance.html");
    for (const badHtml of [maintenance, "<html><body><div>صفحه نامعتبر</div></body></html>"]) {
      let caught: unknown;
      try {
        parseVuCourseActivities(badHtml, "https://vu.um.ac.ir/course/view.php?id=456");
      } catch (err) {
        caught = err;
      }
      expect(isPortalError(caught)).toBe(true);
      if (isPortalError(caught)) {
        expect(caught.code).toBe("PARSE_MISMATCH");
      }
    }
  });

  it("recognizes the Persian plural heading in Moodle's sectioned assignment table", () => {
    const rows = parseVuAssignIndex(`
      <table class="generaltable">
        <tr><th>موضوع</th><th>تکالیف</th><th>مهلت تحویل</th><th>تحویل</th><th>نمره</th></tr>
        <tr><td>۱</td><td><a href="/mod/assign/view.php?id=101">تمرین</a></td>
          <td>-</td><td>تحویل نشده</td><td>-</td></tr>
      </table>`, "https://vu.um.ac.ir/mod/assign/index.php?id=456");
    expect(rows).toMatchObject([{ cmid: "101", title: "تمرین", submissionStatus: "new" }]);
  });

  it("parses vu-assign-index.html without confusing مهلت تحویل with وضعیت تحویل", () => {
    const html = loadFixture("vu-assign-index.html");
    const rows = parseVuAssignIndex(html, "https://vu.um.ac.ir/mod/assign/index.php?id=456");

    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({
      cmid: "1003",
      url: "https://vu.um.ac.ir/mod/assign/view.php?id=1003",
      title: "تمرین اول",
      dueText: "دوشنبه 24 آذر 1405، 23:59",
      dueAt: parsePersianDateTime("دوشنبه ۲۴ آذر ۱۴۰۵، ۲۳:۵۹"),
      submissionStatus: "submitted",
      gradeText: "18.5 / 20",
    });

    expect(rows[1]).toMatchObject({
      cmid: "1006",
      url: "https://vu.um.ac.ir/mod/assign/view.php?id=1006",
      title: "تمرین دوم",
      dueAt: parsePersianDateTime("۱۴۰۵/۰۹/۳۰، ۲۳:۵۹"),
      submissionStatus: "draft",
      gradeText: "-",
    });

    expect(rows[2]).toMatchObject({
      cmid: "1007",
      url: "https://vu.um.ac.ir/mod/assign/view.php?id=1007",
      title: "تمرین سوم",
      dueAt: parsePersianDateTime("۱۴۰۵/۱۰/۰۵، ۲۳:۵۹"),
      submissionStatus: "new",
    });
  });

  it("classifies Moodle English 'No attempt' submission status as 'new'", () => {
    const html = `
      <table class="generaltable">
        <tr><th>Name</th><th>Due date</th><th>Submission status</th><th>Grade</th></tr>
        <tr>
          <td><a href="https://vu.um.ac.ir/mod/assign/view.php?id=2001">Lab 1</a></td>
          <td>1405/10/01 23:59</td>
          <td>No attempt</td>
          <td>-</td>
        </tr>
      </table>
    `;
    const rows = parseVuAssignIndex(html, "https://vu.um.ac.ir/mod/assign/index.php?id=456");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      cmid: "2001",
      title: "Lab 1",
      submissionStatus: "new",
    });
  });

  it("handles empty/no-assignments pages cleanly and throws PARSE_MISMATCH on invalid assign index HTML", () => {
    expect(
      parseVuAssignIndex(
        '<div id="region-main"><div class="alert">هیچ تکلیفی در این درس وجود ندارد</div></div>',
        "https://vu.um.ac.ir/mod/assign/index.php?id=456",
      ),
    ).toEqual([]);

    expect(
      parseVuAssignIndex(
        '<table class="generaltable"><tr><th>نام</th><th>مهلت تحویل</th><th>وضعیت تحویل</th></tr></table>',
        "https://vu.um.ac.ir/mod/assign/index.php?id=456",
      ),
    ).toEqual([]);

    let caught: unknown;
    try {
      parseVuAssignIndex(loadFixture("pooya-maintenance.html"), "https://vu.um.ac.ir/mod/assign/index.php?id=456");
    } catch (err) {
      caught = err;
    }
    expect(isPortalError(caught)).toBe(true);
    if (isPortalError(caught)) {
      expect(caught.code).toBe("PARSE_MISMATCH");
    }
  });

  it("parses Persian [data-region=\"activity-dates\"] open and due dates", () => {
    const html = `
      <div id="region-main">
        <div data-region="activity-dates">
          <div><strong>باز می‌شود:</strong> شنبه ۲۵ آذر ۱۴۰۵، ۰۹:۰۰</div>
          <div><strong>مهلت تحویل:</strong> سه‌شنبه ۲۸ آذر ۱۴۰۵، ۲۳:۵۹</div>
        </div>
      </div>
    `;
    const dates = parseVuActivityDates(html);
    expect(dates).toEqual({
      opensAt: parsePersianDateTime("شنبه ۲۵ آذر ۱۴۰۵، ۰۹:۰۰"),
      dueAt: parsePersianDateTime("سه‌شنبه ۲۸ آذر ۱۴۰۵، ۲۳:۵۹"),
    });
  });

  it("extracts dashboard course links while excluding site course id=1 and deduplicating", () => {
    const html = `
      <nav>
        <a href="https://vu.um.ac.ir/course/view.php?id=1">صفحه اصلی سایت</a>
        <a href="/course/view.php?id=456">مبانی برنامه‌سازی</a>
        <a href="https://vu.um.ac.ir/course/view.php?id=456"></a>
        <a href="https://vu.um.ac.ir/course/view.php?id=789">ساختمان داده</a>
      </nav>
    `;
    expect(parseVuDashboardCourseLinks(html, "https://vu.um.ac.ir/my/")).toEqual([
      {
        courseId: "456",
        title: "مبانی برنامه‌سازی",
        url: "https://vu.um.ac.ir/course/view.php?id=456",
      },
      {
        courseId: "789",
        title: "ساختمان داده",
        url: "https://vu.um.ac.ir/course/view.php?id=789",
      },
    ]);
  });
});

describe("VU client", () => {
  it("fetchVuCourses sends allowlisted Moodle AJAX payload and maps inprogress courses", async () => {
    const seenRequests: Array<{ url: string; body: unknown }> = [];
    const http = makeHttp((url, init) => {
      seenRequests.push({
        url,
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response(
        JSON.stringify([
          {
            error: false,
            data: {
              courses: [
                {
                  id: 456,
                  fullname: "مبانی برنامه‌سازی",
                  viewurl: "https://vu.um.ac.ir/course/view.php?id=456",
                },
                {
                  id: 789,
                  shortname: "DS-1405",
                  viewurl: "/course/view.php?id=789",
                },
              ],
            },
          },
        ]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const courses = await fetchVuCourses(http, "sess_abc", "", 1_700_000_000_000);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]!.url).toBe(
      "https://vu.um.ac.ir/lib/ajax/service.php?sesskey=sess_abc&info=core_course_get_enrolled_courses_by_timeline_classification",
    );
    expect(seenRequests[0]!.body).toEqual([
      {
        index: 0,
        methodname: "core_course_get_enrolled_courses_by_timeline_classification",
        args: {
          offset: 0,
          limit: 0,
          classification: "inprogress",
          sort: "fullname",
          customfieldname: "",
          customfieldvalue: "",
        },
      },
    ]);
    expect(courses).toEqual([
      {
        courseId: "456",
        url: "https://vu.um.ac.ir/course/view.php?id=456",
        title: "مبانی برنامه‌سازی",
        isMuted: false,
        initialized: false,
        lastCheckedAt: null,
      },
      {
        courseId: "789",
        url: "https://vu.um.ac.ir/course/view.php?id=789",
        title: "DS-1405",
        isMuted: false,
        initialized: false,
        lastCheckedAt: null,
      },
    ]);
  });

  it("fetchVuCourses falls back to dashboard HTML links when AJAX returns 0 courses or non-auth failure", async () => {
    const dashboardHtml = `<div class="courses"><a href="/course/view.php?id=456">مبانی برنامه‌سازی</a></div>`;

    const emptyAjaxHttp = makeHttp(() =>
      new Response(JSON.stringify([{ error: false, data: { courses: [] } }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const fromEmpty = await fetchVuCourses(emptyAjaxHttp, "sess_1", dashboardHtml);
    expect(fromEmpty).toHaveLength(1);
    expect(fromEmpty[0]!.courseId).toBe("456");

    const errorAjaxHttp = makeHttp(() =>
      new Response(JSON.stringify([{ error: true, exception: { errorcode: "webserviceerror" } }]), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const fromError = await fetchVuCourses(errorAjaxHttp, "sess_1", dashboardHtml);
    expect(fromError).toHaveLength(1);
    expect(fromError[0]!.title).toBe("مبانی برنامه‌سازی");

    const authErrorHttp = makeHttp(() =>
      new Response(
        JSON.stringify([{ error: true, exception: { errorcode: "servicerequireslogin", message: "Not logged in" } }]),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await expect(fetchVuCourses(authErrorHttp, "sess_expired", dashboardHtml)).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
  });

  it("fetchVuActionEvents posts allowlisted payload, normalizes seconds->ms, extracts cmid, and skips forum", async () => {
    const fixtureJson = loadFixture("vu-action-events.json");
    const seen: Array<{ url: string; body: unknown }> = [];
    const http = makeHttp((url, init) => {
      seen.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      return new Response(fixtureJson, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    const nowSec = 1_797_000_000;
    const events = await fetchVuActionEvents(http, "sess_xyz", nowSec);

    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(
      "https://vu.um.ac.ir/lib/ajax/service.php?sesskey=sess_xyz&info=core_calendar_get_action_events_by_timesort",
    );
    expect(seen[0]!.body).toEqual([
      {
        index: 0,
        methodname: "core_calendar_get_action_events_by_timesort",
        args: {
          timesortfrom: nowSec - 30 * 86400,
          limitnum: 50,
          limittononsuspendedevents: true,
        },
      },
    ]);

    expect(events).toEqual([
      {
        eventId: "5001",
        cmid: "1003",
        courseId: "456",
        courseName: "مبانی برنامه‌سازی",
        moduleType: "assign",
        title: "تمرین اول",
        url: "https://vu.um.ac.ir/mod/assign/view.php?id=1003",
        dueAt: 1797280140 * 1000,
        eventType: "due",
      },
      {
        eventId: "5002",
        cmid: "1004",
        courseId: "456",
        courseName: "مبانی برنامه‌سازی",
        moduleType: "quiz",
        title: "آزمون میان‌ترم",
        url: "https://vu.um.ac.ir/mod/quiz/view.php?id=1004",
        dueAt: 1797409800 * 1000,
        eventType: "close",
      },
    ]);
  });

  it("fetchVuActionEvents falls back to extractCmidFromUrl when cmid is 0 and skips zero-only ids", async () => {
    const payload = JSON.stringify([
      {
        error: false,
        data: {
          events: [
            {
              id: 6001,
              cmid: 0,
              instance: 0,
              modulename: "assign",
              activityname: "تمرین با cmid صفر",
              url: "https://vu.um.ac.ir/mod/assign/view.php?id=3045",
              timesort: 1797280140,
              eventtype: "due",
              course: { id: 456, fullname: "الگوریتم" },
            },
            {
              id: 6002,
              cmid: 0,
              instance: 0,
              modulename: "assign",
              activityname: "رویداد بدون شناسه معتبر",
              url: "https://vu.um.ac.ir/my/",
              timesort: 1797280140,
              eventtype: "due",
              course: { id: 456, fullname: "الگوریتم" },
            },
          ],
        },
      },
    ]);
    const http = makeHttp(
      () =>
        new Response(payload, {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );

    const events = await fetchVuActionEvents(http, "sess_zero", 1_797_000_000);
    expect(events).toHaveLength(1);
    expect(events[0]?.cmid).toBe("3045");
  });

  it("course, assign index, and activity fetchers throw AUTH_FAILED when redirected to login", async () => {
    const http = makeHttp((url) => {
      if (url.includes("/login/")) {
        return new Response('<form action="/login/index.php"><input type="password" name="password"></form>', {
          status: 200,
          headers: { "Content-Type": "text/html" },
        });
      }
      return new Response("", {
        status: 302,
        headers: { Location: "https://vu.um.ac.ir/login/index.php" },
      });
    });

    await expect(fetchVuCoursePage(http, "https://vu.um.ac.ir/course/view.php?id=456")).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
    await expect(fetchVuAssignIndex(http, "456")).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
    await expect(fetchVuActivityPage(http, "https://vu.um.ac.ir/mod/assign/view.php?id=1003")).rejects.toMatchObject({
      code: "AUTH_FAILED",
    });
  });
});

describe("Review Focus #5: VU baseline-safe diff engine", () => {
  it("emits zero events on baseline bootstrap, then detects new_file, new_deadline, +72h deadline_changed, and submission_changed", () => {
    const courseHtml = loadFixture("vu-course.html");
    const assignHtml = loadFixture("vu-assign-index.html");
    const courseUrl = "https://vu.um.ac.ir/course/view.php?id=456";
    const baseNow = 1_790_000_000_000;

    const activities = parseVuCourseActivities(courseHtml, courseUrl);
    const submissions = parseVuAssignIndex(assignHtml, "https://vu.um.ac.ir/mod/assign/index.php?id=456");

    const assignDueMs = parsePersianDateTime("دوشنبه ۲۴ آذر ۱۴۰۵، ۲۳:۵۹")!;
    const quizDueMs = parsePersianDateTime("چهارشنبه ۲۶ آذر ۱۴۰۵، ۱۲:۰۰")!;

    const actionEvents = [
      {
        eventId: "5001",
        cmid: "1003",
        courseId: "456",
        courseName: "مبانی برنامه‌سازی",
        moduleType: "assign",
        title: "تمرین اول",
        url: "https://vu.um.ac.ir/mod/assign/view.php?id=1003",
        dueAt: assignDueMs,
        eventType: "due",
      },
      {
        eventId: "5002",
        cmid: "1004",
        courseId: "456",
        courseName: "مبانی برنامه‌سازی",
        moduleType: "quiz",
        title: "آزمون میان‌ترم",
        url: "https://vu.um.ac.ir/mod/quiz/view.php?id=1004",
        dueAt: quizDueMs,
        eventType: "close",
      },
    ];

    // 1. Baseline bootstrap (initialized: false) -> ZERO events!
    const baseline = diffVuCourseItems({
      courseId: "456",
      prevItems: [],
      activities,
      actionEvents,
      submissions,
      initialized: false,
      nowMs: baseNow,
    });
    expect(baseline.events).toEqual([]);
    expect(baseline.items).toHaveLength(6);
    const baseAssign = baseline.items.find((i) => i.cmid === "1003")!;
    expect(baseAssign.submissionStatus).toBe("submitted");
    expect(baseAssign.dueAt).toBe(assignDueMs);
    expect(baseAssign.firstSeenAt).toBe(baseNow);

    // 2. Subsequent poll: new PDF + new assign (status "new")
    const laterNow = baseNow + 3600_000;
    const newAssignDueMs = assignDueMs + 7 * 86_400_000;
    const activitiesWithNew = [
      ...activities,
      {
        cmid: "1010",
        moduleType: "resource",
        title: "اسلاید فصل دوم.pdf",
        url: "https://vu.um.ac.ir/mod/resource/view.php?id=1010",
        sectionName: "فصل دوم",
        inlineDueAt: null,
        inlineOpensAt: null,
      },
      {
        cmid: "1011",
        moduleType: "assign",
        title: "تمرین چهارم",
        url: "https://vu.um.ac.ir/mod/assign/view.php?id=1011",
        sectionName: "فصل دوم",
        inlineDueAt: newAssignDueMs,
        inlineOpensAt: null,
      },
    ];
    const submissionsWithNew = [
      ...submissions,
      {
        cmid: "1011",
        url: "https://vu.um.ac.ir/mod/assign/view.php?id=1011",
        title: "تمرین چهارم",
        dueText: "۱۴۰۵/۱۰/۰۱، ۲۳:۵۹",
        dueAt: newAssignDueMs,
        submissionStatus: "new" as const,
        gradeText: "-",
      },
    ];

    const poll2 = diffVuCourseItems({
      courseId: "456",
      prevItems: baseline.items,
      activities: activitiesWithNew,
      actionEvents,
      submissions: submissionsWithNew,
      initialized: true,
      nowMs: laterNow,
    });

    expect(poll2.events).toHaveLength(2);
    expect(poll2.events[0]).toMatchObject({
      type: "new_file",
      courseId: "456",
      item: { cmid: "1010", moduleType: "resource", firstSeenAt: laterNow },
    });
    expect(poll2.events[1]).toMatchObject({
      type: "new_deadline",
      courseId: "456",
      item: { cmid: "1011", moduleType: "assign", submissionStatus: "new", dueAt: newAssignDueMs },
    });

    // Preserves firstSeenAt for existing items
    expect(poll2.items.find((i) => i.cmid === "1001")!.firstSeenAt).toBe(baseNow);

    // 3. Professor extends تمرین چهارم deadline by +72h AND ignores tiny <60s jitter on quiz
    const poll3Now = laterNow + 3600_000;
    const extendedDueMs = newAssignDueMs + 72 * 3600 * 1000;
    const actionEventsPoll3 = [
      ...actionEvents,
      {
        eventId: "5011",
        cmid: "1011",
        courseId: "456",
        courseName: "مبانی برنامه‌سازی",
        moduleType: "assign",
        title: "تمرین چهارم",
        url: "https://vu.um.ac.ir/mod/assign/view.php?id=1011",
        dueAt: extendedDueMs,
        eventType: "due",
      },
    ].map((ev) => (ev.cmid === "1004" ? { ...ev, dueAt: quizDueMs + 15_000 } : ev));

    const poll3 = diffVuCourseItems({
      courseId: "456",
      prevItems: poll2.items,
      activities: activitiesWithNew,
      actionEvents: actionEventsPoll3,
      submissions: submissionsWithNew,
      initialized: true,
      nowMs: poll3Now,
    });

    expect(poll3.events).toHaveLength(1);
    expect(poll3.events[0]).toMatchObject({
      type: "deadline_changed",
      courseId: "456",
      previousDueAt: newAssignDueMs,
      item: { cmid: "1011", dueAt: extendedDueMs },
    });

    // 4. Student submits تمرین چهارم -> flips submissionStatus to "submitted", emits submission_changed ONLY
    const poll4Now = poll3Now + 3600_000;
    const submissionsPoll4 = submissionsWithNew.map((s) =>
      s.cmid === "1011" ? { ...s, submissionStatus: "submitted" as const } : s,
    );

    const poll4 = diffVuCourseItems({
      courseId: "456",
      prevItems: poll3.items,
      activities: activitiesWithNew,
      actionEvents: actionEventsPoll3,
      submissions: submissionsPoll4,
      initialized: true,
      nowMs: poll4Now,
    });

    expect(poll4.events).toHaveLength(1);
    expect(poll4.events[0]).toMatchObject({
      type: "submission_changed",
      courseId: "456",
      previousStatus: "new",
      item: { cmid: "1011", submissionStatus: "submitted" },
    });
    expect(poll4.events.some((e) => e.type === "new_deadline" || e.type === "deadline_changed")).toBe(false);
    // contentHash updated on state change
    const prevHash = (poll3.items.find((i) => i.cmid === "1011") as VuItemRecord).contentHash;
    const nextHash = (poll4.items.find((i) => i.cmid === "1011") as VuItemRecord).contentHash;
    expect(nextHash).not.toBe(prevHash);
  });
});
