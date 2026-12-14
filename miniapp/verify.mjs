// The browser sees the production HTML and bundles. No network requests leave this test.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";
import { resolve } from "node:path";
import { mkdir } from "node:fs/promises";

const browser = await chromium.launch({ channel: process.env.BROWSER_CHANNEL || "chrome" });
const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
page.setDefaultTimeout(4500);
const errors = [];
page.on("pageerror", (err) => errors.push(err.message));
page.on("console", (m) => {
  if (m.type() === "error" && !(expired && m.text().includes("401"))) errors.push(m.text().slice(0, 250));
});
const days = Array.from({ length: 14 }, (_, i) => ({
  weekday: ["شنبه", "یکشنبه", "دوشنبه", "سه‌شنبه", "چهارشنبه", "پنجشنبه", "جمعه"][i % 7],
  date: (21 + i).toLocaleString("fa") + " آذر",
  slots: [],
  parity: i < 7 ? "زوج" : "فرد",
}));
days[2].slots = [
  {
    from: 600,
    until: 720,
    start: "۱۰:۰۰",
    end: "۱۲:۰۰",
    place: "مهندسی، کلاس ۲۰۴",
    teacher: "مهندس کریمی",
    name: "شبکه‌های کامپیوتری",
  },
  { from: 840, until: 960, start: "۱۴:۰۰", end: "۱۶:۰۰", place: "علوم پایه، تالار ۱", name: "ریاضی عمومی ۱" },
];
days[2].meal = { options: ["زرشک‌پلو با مرغ", "خوراک لوبیا"], reserved: "زرشک‌پلو با مرغ" };
const task = {
  today: true,
  urgent: true,
  minute: 1439,
  name: "تمرین سوم برنامه‌سازی",
  course: "مبانی برنامه‌سازی",
  done: false,
  status: "پیش‌نویس",
  type: "تکلیف",
  deadline: "۲۳ آذر، ۲۳:۵۹",
  remaining: "۱۴ ساعت",
  url: "https://vu.um.ac.ir/mod/assign/view.php?id=4",
  calendar: "https://calendar.google.com/calendar/render",
};
const data = {
  days,
  today: 2,
  minute: 565,
  date: "دوشنبه، ۲۳ آذر ۱۴۰۵",
  notes: { todo: "در ۱۵ دقیقهٔ اخیر، ۱ از ۳ درس فعال بررسی شد · تقویم: زمان بررسی ثبت نشده" },
  latest: "۲۳ آذر، ۰۹:۴۵",
  limit: 3,
  tasks: [task, { ...task, name: "تمرین قبل", done: true, type: "آزمون", opens: "۲۳ آذر، ۱۰:۰۰" }],
  grades: [{ name: "ریاضی", grades: [["تمرین", "۱۸ از ۲۰"]] }],
  attendance: [{ name: "مبانی", total: 14, dates: ["۱۶ آذر"], count: 2 }],
};
let sessions = 0,
  expired = false;
const mockTelegram = `
 const events={}
 const back=new Set()
 window.Telegram={WebApp:{ready(){},expand(){},initData:"test",colorScheme:"light",themeParams:{button_color:"#08726e",button_text_color:"#fafffe"},
 onEvent(k,fn){(events[k]??=new Set()).add(fn)},offEvent(k,fn){events[k]?.delete(fn)},
 BackButton:{show(){},hide(){},onClick(fn){back.add(fn)},offClick(fn){back.delete(fn)}}}}
 window.changeTheme=(mode,color)=>{Telegram.WebApp.colorScheme=mode;Telegram.WebApp.themeParams.button_color=color;events.themeChanged.forEach(fn=>fn())}
 window.pressBack=()=>[...back].forEach(fn=>fn())
`;
await page.route("**/*", async (route) => {
  const req = route.request(),
    url = new URL(req.url());
  if (url.origin === "https://telegram.org")
    return route.fulfill({ contentType: "application/javascript", body: mockTelegram });
  if (url.origin !== "https://bot.example") return route.abort();
  if (url.pathname.startsWith("/admin/")) {
    const file = url.pathname.slice(7) || "index.html";
    if (!/^[\w.-]+$/.test(file)) return route.abort();
    return route.fulfill({
      path: resolve("public/admin", file),
      headers: {
        "Content-Security-Policy":
          "default-src 'none'; script-src 'self' https://telegram.org; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'",
      },
    });
  }
  if (url.pathname === "/api/admin/session") {
    sessions++;
    return route.fulfill({ json: { firstName: "امیرمهدی", token: "demo" } });
  }
  assert.equal(req.headers().authorization, "Bearer demo");
  if (expired) return route.fulfill({ status: 401, json: { error: "REOPEN" } });
  return route.fulfill({
    json: url.pathname.endsWith("/student")
      ? data
      : {
          active: true,
          mode: "DIRECT",
          sessions: {},
          success: {},
          configured: true,
          linked: true,
          events: [],
        },
  });
});
const click = (label) => page.getByRole("button", { name: label, exact: true }).click();
const visible = (text) => page.getByText(text, { exact: true }).first().waitFor();
const width = async (w, h) => {
  await page.setViewportSize({ width: w, height: h });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
};
try {
  await page.goto("https://bot.example/admin/?tab=student");
  await visible("شبکه‌های کامپیوتری");
  await page.evaluate(() => document.fonts.ready);
  await mkdir("dist", { recursive: true });
  await page.screenshot({ path: "dist/light.png" });
  await page.evaluate(() => window.changeTheme("dark", "#69dace"));
  await page.screenshot({ path: "dist/dark.png" });
  await page.evaluate(() => window.changeTheme("dark", "#314f86"));
  assert.equal(
    await page.locator(".hero button").evaluate((b) => getComputedStyle(b).backgroundColor),
    "rgb(49, 79, 134)",
  );
  await width(320, 710);
  await click("جزئیات کلاس");
  await visible("مهندس کریمی");
  await page.evaluate(() => window.pressBack());
  await page.locator("dialog").waitFor({ state: "detached" });
  await click("برنامه");
  await click("هفتهٔ آینده");
  await visible("هفتهٔ فرد");
  await click("نمایش کل هفته");
  await click("بستن");
  await click("تکالیف");
  await visible(data.notes.todo);
  assert.equal(await page.locator("footer span").count(), 0);
  await width(320, 710);
  await click("تحویل شده");
  await visible("تمرین قبل");
  await page.locator(".row").first().click();
  await visible("۲۳ آذر، ۱۰:۰۰");
  assert.equal(await page.locator("dialog a").count(), 2);
  await click("بستن");
  await click("تغذیه");
  await page.locator(".row").first().click();
  await visible("خوراک لوبیا");
  await click("بستن");
  await click("درس‌ها");
  await page.locator(".row").first().click();
  await visible("۱۸ از ۲۰");
  await click("بستن");
  await click("حضور و غیاب");
  await page.locator(".row").first().click();
  await visible("۱۶ آذر");
  await click("بستن");
  await click("مدیریت");
  await visible("ویرایش اطلاعات ورود");
  await click("بازگشت به مینی‌اپ");
  await visible("شبکه‌های کامپیوتری");
  await width(430, 932);
  assert.equal(sessions, 1);
  assert.deepEqual(errors, []);
  expired = true;
  await click("تازه‌سازی");
  await page.getByText(/نشست معتبر نیست/).waitFor();
  assert.equal(await page.locator(".phone").count(), 0);
  assert.deepEqual(errors, []);
  console.log("Student navigation, themes, details, panel handoff and expiry passed");
} finally {
  if (errors.length) console.log(errors);
  await browser.close();
}
