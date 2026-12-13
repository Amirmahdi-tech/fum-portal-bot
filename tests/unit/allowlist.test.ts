import { describe, expect, it } from "vitest";
import {
  ALLOWED_HOSTS,
  ALLOWED_VU_AJAX_METHODS,
  assertReadOnlyAllowed,
  buildPooyaCustomReadOnlyRules,
} from "../../src/portal/allowlist";
import { PortalError } from "../../src/portal/errors";

function expectForbiddenWrite(fn: () => void): void {
  try {
    fn();
    expect.unreachable("Expected PortalError(FORBIDDEN_WRITE)");
  } catch (err) {
    expect(err).toBeInstanceOf(PortalError);
    expect((err as PortalError).code).toBe("FORBIDDEN_WRITE");
  }
}

describe("assertReadOnlyAllowed", () => {
  it("exposes expected hosts and Moodle AJAX methods", () => {
    expect(ALLOWED_HOSTS).toEqual(new Set(["oauth.um.ac.ir", "pooya.um.ac.ir", "vu.um.ac.ir"]));
    expect(ALLOWED_VU_AJAX_METHODS).toEqual(
      new Set([
        "core_course_get_enrolled_courses_by_timeline_classification",
        "core_calendar_get_action_events_by_timesort",
      ]),
    );
  });

  it("allows verified GET and HEAD paths on oauth, pooya, and vu", () => {
    const allowedGets = [
      "https://oauth.um.ac.ir/openapi-oauth/login?client_id=pooya",
      "https://oauth.um.ac.ir/openapi-oauth/authorize",
      "https://pooya.um.ac.ir/",
      "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php",
      "https://pooya.um.ac.ir/educ/educfac/ShowStSchedule.php",
      "https://pooya.um.ac.ir/educ/stu_portal/GradeItems.php",
      "https://pooya.um.ac.ir/educ/stu_portal/Attendance.php",
      "https://pooya.um.ac.ir/nutrition/ShowFoodProgram.php",
      "https://pooya.um.ac.ir/nutrition/ShowStudentReserves.php",
      "https://pooya.um.ac.ir/nutrition/reserve/MealProgramPage.php",
      "https://pooya.um.ac.ir/nutrition/report/ViewReserves.php",
      "https://pooya.um.ac.ir/food/ShowMenu.php",
      "https://vu.um.ac.ir/",
      "https://vu.um.ac.ir/login/index.php",
      "https://vu.um.ac.ir/auth/oauth2/login.php?id=1",
      "https://vu.um.ac.ir/admin/oauth2callback.php?code=abc",
      "https://vu.um.ac.ir/my/",
      "https://vu.um.ac.ir/course/view.php?id=123",
      "https://vu.um.ac.ir/mod/assign/index.php?id=123",
      "https://vu.um.ac.ir/mod/assign/view.php?id=456",
      "https://vu.um.ac.ir/mod/quiz/index.php?id=123",
      "https://vu.um.ac.ir/mod/quiz/view.php?id=789",
      "https://vu.um.ac.ir/mod/resource/view.php?id=11",
      "https://vu.um.ac.ir/mod/folder/view.php?id=12",
      "https://vu.um.ac.ir/mod/url/view.php?id=13",
      "https://vu.um.ac.ir/mod/page/view.php?id=14",
    ];

    for (const url of allowedGets) {
      expect(() => assertReadOnlyAllowed("GET", url)).not.toThrow();
      expect(() => assertReadOnlyAllowed("HEAD", url)).not.toThrow();
    }
  });

  it("blocks non-HTTPS protocols and non-allowlisted hosts", () => {
    expectForbiddenWrite(() => assertReadOnlyAllowed("GET", "http://pooya.um.ac.ir/"));
    expectForbiddenWrite(() => assertReadOnlyAllowed("GET", "https://evil.example.com/"));
    expectForbiddenWrite(() => assertReadOnlyAllowed("GET", "https://um.ac.ir/"));
    expectForbiddenWrite(() => assertReadOnlyAllowed("GET", "https://sub.pooya.um.ac.ir/gateway/"));
    expectForbiddenWrite(() => assertReadOnlyAllowed("GET", "not-a-valid-url"));
  });

  it("blocks mutating keywords even under allowed prefixes and unverified paths", () => {
    const blockedGets = [
      "https://pooya.um.ac.ir/gateway/logout.php",
      "https://vu.um.ac.ir/login/logout.php",
      "https://pooya.um.ac.ir/gateway/ReserveFood.php",
      "https://pooya.um.ac.ir/gateway/cancel_item.php",
      "https://pooya.um.ac.ir/gateway/delete.php",
      "https://pooya.um.ac.ir/gateway/submitForm.php",
      "https://pooya.um.ac.ir/gateway/saveProfile.php",
      "https://pooya.um.ac.ir/gateway/buyMeal.php",
      "https://pooya.um.ac.ir/gateway/payTuition.php",
      "https://pooya.um.ac.ir/educ/UnknownPage.php",
      "https://pooya.um.ac.ir/nutrition/ReserveFood.php",
      "https://pooya.um.ac.ir/nutrition/ShowStudentReserve.php",
      "https://pooya.um.ac.ir/nutrition/ShowStudentReserves.php?action=cancel",
      "https://pooya.um.ac.ir/nutrition/reserve/ReservePage.php",
      "https://pooya.um.ac.ir/nutrition/reserve/MealProgramPage.php?action=reserve",
      "https://pooya.um.ac.ir/nutrition/report/ViewReserves.php?action=cancel",
      "https://pooya.um.ac.ir/food/cancel_order.php",
      "https://pooya.um.ac.ir/educ/stu_portal/submitExcuse.php",
      "https://vu.um.ac.ir/mod/assign/submission.php",
      "https://vu.um.ac.ir/lib/ajax/service.php",
    ];

    for (const url of blockedGets) {
      expectForbiddenWrite(() => assertReadOnlyAllowed("GET", url));
    }
  });

  it("blocks PUT, PATCH, DELETE, and arbitrary POST endpoints", () => {
    expectForbiddenWrite(() => assertReadOnlyAllowed("PUT", "https://vu.um.ac.ir/my/"));
    expectForbiddenWrite(() => assertReadOnlyAllowed("PATCH", "https://vu.um.ac.ir/my/"));
    expectForbiddenWrite(() => assertReadOnlyAllowed("DELETE", "https://vu.um.ac.ir/my/"));
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed("POST", "https://pooya.um.ac.ir/educ/stu_portal/GradeItems.php", "a=1"),
    );
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed("POST", "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php", "a=1"),
    );
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed("POST", "https://pooya.um.ac.ir/nutrition/ShowStudentReserves.php", "a=1"),
    );
  });

  it("allows OAuth login POST and explicitly marked auto-post OAuth callbacks", () => {
    expect(() =>
      assertReadOnlyAllowed("POST", "https://oauth.um.ac.ir/openapi-oauth/login", "username=1"),
    ).not.toThrow();

    expect(() =>
      assertReadOnlyAllowed(
        "POST",
        "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php",
        "code=123",
        undefined,
        { isAutoPostForm: true },
      ),
    ).not.toThrow();

    expect(() =>
      assertReadOnlyAllowed(
        "POST",
        "https://vu.um.ac.ir/admin/oauth2callback.php",
        "code=123",
        undefined,
        { isAutoPostForm: true },
      ),
    ).not.toThrow();

    expect(() =>
      assertReadOnlyAllowed(
        "POST",
        "https://vu.um.ac.ir/auth/oauth2/callback.php",
        "state=xyz",
        undefined,
        { isAutoPostForm: true },
      ),
    ).not.toThrow();
  });

  it("validates Moodle AJAX service.php info param and every methodname in JSON array body", () => {
    const validBody = JSON.stringify([
      {
        index: 0,
        methodname: "core_course_get_enrolled_courses_by_timeline_classification",
        args: { classification: "inprogress" },
      },
      {
        index: 1,
        methodname: "core_calendar_get_action_events_by_timesort",
        args: { limitnum: 20 },
      },
    ]);

    expect(() =>
      assertReadOnlyAllowed(
        "POST",
        "https://vu.um.ac.ir/lib/ajax/service.php?sesskey=abc&info=core_course_get_enrolled_courses_by_timeline_classification",
        validBody,
      ),
    ).not.toThrow();

    expect(() =>
      assertReadOnlyAllowed("POST", "https://vu.um.ac.ir/lib/ajax/service.php?sesskey=abc", validBody),
    ).not.toThrow();

    // Mutating method in body
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed(
        "POST",
        "https://vu.um.ac.ir/lib/ajax/service.php?sesskey=abc",
        JSON.stringify([{ index: 0, methodname: "mod_assign_save_submission", args: {} }]),
      ),
    );

    // Mutating method in info query param even if body is valid
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed(
        "POST",
        "https://vu.um.ac.ir/lib/ajax/service.php?sesskey=abc&info=mod_assign_save_submission",
        validBody,
      ),
    );

    // Malformed / non-array / empty body
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed("POST", "https://vu.um.ac.ir/lib/ajax/service.php?sesskey=abc", "{not-json"),
    );
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed(
        "POST",
        "https://vu.um.ac.ir/lib/ajax/service.php?sesskey=abc",
        JSON.stringify({ methodname: "core_course_get_enrolled_courses_by_timeline_classification" }),
      ),
    );
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed("POST", "https://vu.um.ac.ir/lib/ajax/service.php?sesskey=abc", "[]"),
    );
  });

  it("supports extraRules while still blocking mutating path keywords", () => {
    const rules = [
      { host: "pooya.um.ac.ir", method: "GET" as const, pathPrefix: "/educ/stu_portal/FoodMenu.php" },
      { host: "pooya.um.ac.ir", method: "POST" as const, pathPrefix: "/educ/stu_portal/FoodRead.php" },
    ];

    expect(() =>
      assertReadOnlyAllowed("GET", "https://pooya.um.ac.ir/educ/stu_portal/FoodMenu.php?week=1", null, rules),
    ).not.toThrow();
    expect(() =>
      assertReadOnlyAllowed("POST", "https://pooya.um.ac.ir/educ/stu_portal/FoodRead.php", "x=1", rules),
    ).not.toThrow();

    const unsafeRules = [
      { host: "pooya.um.ac.ir", method: "POST" as const, pathPrefix: "/educ/stu_portal/ReserveFood.php" },
    ];
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed("POST", "https://pooya.um.ac.ir/educ/stu_portal/ReserveFood.php", "id=1", unsafeRules),
    );
  });

  it("blocks percent-encoded mutating path segments on allowed prefixes", () => {
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed("GET", "https://pooya.um.ac.ir/gateway/%6cogout.php"),
    );
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed("GET", "https://pooya.um.ac.ir/nutrition/%72eserve.php"),
    );
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed("GET", "https://pooya.um.ac.ir/gateway/view.php?action=%64elete"),
    );
  });

  it("blocks duplicate Moodle AJAX info query parameters when any value is not allowlisted", () => {
    const validBody = JSON.stringify([
      {
        index: 0,
        methodname: "core_course_get_enrolled_courses_by_timeline_classification",
        args: { classification: "inprogress" },
      },
    ]);

    expectForbiddenWrite(() =>
      assertReadOnlyAllowed(
        "POST",
        "https://vu.um.ac.ir/lib/ajax/service.php?sesskey=abc&info=core_course_get_enrolled_courses_by_timeline_classification&info=mod_assign_save_submission",
        validBody,
      ),
    );
  });

  it("buildPooyaCustomReadOnlyRules allows calibrated Pooya reserve GET path while blocking actions, POST, and unsafe custom URLs", () => {
    const rules = buildPooyaCustomReadOnlyRules({
      pooyaFoodMenuUrl: "https://pooya.um.ac.ir/nutrition/CustomFoodMenu.php",
      pooyaFoodReserveUrl: "https://pooya.um.ac.ir/nutrition/PATH_TO_RESERVES.php",
      pooyaAttendanceUrl: "https://pooya.um.ac.ir/educ/stu_portal/CustomAttendance.php",
    });

    expect(rules).toEqual([
      {
        host: "pooya.um.ac.ir",
        method: "GET",
        pathPrefix: "/nutrition/CustomFoodMenu.php",
        exactPath: true,
        allowReadOnlyReservePath: false,
      },
      {
        host: "pooya.um.ac.ir",
        method: "GET",
        pathPrefix: "/nutrition/PATH_TO_RESERVES.php",
        exactPath: true,
        allowReadOnlyReservePath: true,
      },
      {
        host: "pooya.um.ac.ir",
        method: "GET",
        pathPrefix: "/educ/stu_portal/CustomAttendance.php",
        exactPath: true,
        allowReadOnlyReservePath: false,
      },
    ]);

    // Calibrated reserve URL succeeds on GET / HEAD with benign query params
    expect(() =>
      assertReadOnlyAllowed(
        "GET",
        "https://pooya.um.ac.ir/nutrition/PATH_TO_RESERVES.php?term=4051",
        null,
        rules,
      ),
    ).not.toThrow();
    expect(() =>
      assertReadOnlyAllowed(
        "HEAD",
        "https://pooya.um.ac.ir/nutrition/PATH_TO_RESERVES.php",
        null,
        rules,
      ),
    ).not.toThrow();

    // Mutating query actions, POST, and subpath extensions STILL throw FORBIDDEN_WRITE
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed(
        "GET",
        "https://pooya.um.ac.ir/nutrition/PATH_TO_RESERVES.php?action=reserve",
        null,
        rules,
      ),
    );
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed(
        "GET",
        "https://pooya.um.ac.ir/nutrition/PATH_TO_RESERVES.php?action=cancel",
        null,
        rules,
      ),
    );
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed(
        "POST",
        "https://pooya.um.ac.ir/nutrition/PATH_TO_RESERVES.php",
        "food=1",
        rules,
      ),
    );
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed(
        "GET",
        "https://pooya.um.ac.ir/nutrition/PATH_TO_RESERVES.php/extra",
        null,
        rules,
      ),
    );

    // Non-reserve mutating keywords in calibrated reserve path STILL throw FORBIDDEN_WRITE
    const cancelReserveRules = buildPooyaCustomReadOnlyRules({
      pooyaFoodReserveUrl: "https://pooya.um.ac.ir/nutrition/cancel_reserve.php",
    });
    expectForbiddenWrite(() =>
      assertReadOnlyAllowed(
        "GET",
        "https://pooya.um.ac.ir/nutrition/cancel_reserve.php",
        null,
        cancelReserveRules,
      ),
    );

    // Non-pooya hosts, non-HTTPS, credentials, and root "/" custom URLs are ignored
    expect(
      buildPooyaCustomReadOnlyRules({
        pooyaFoodMenuUrl: "https://evil.example.com/nutrition/menu.php",
        pooyaFoodReserveUrl: "https://pooya.um.ac.ir/",
        pooyaAttendanceUrl: "http://pooya.um.ac.ir/educ/stu_portal/Attendance.php",
      }),
    ).toEqual([]);
    expect(
      buildPooyaCustomReadOnlyRules({
        pooyaFoodMenuUrl: "https://user:pass@pooya.um.ac.ir/nutrition/menu.php",
        pooyaFoodReserveUrl: "https://pooya.um.ac.ir///",
        pooyaAttendanceUrl: "not-a-url",
      }),
    ).toEqual([]);
  });
});
