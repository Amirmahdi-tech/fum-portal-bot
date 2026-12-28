import { seal } from "./seal.js";
const $ = (id) => document.getElementById(id);
const telegram = window.Telegram?.WebApp;
const dateFmt = new Intl.DateTimeFormat("fa-IR", {
  timeZone: "Asia/Tehran",
  day: "numeric",
  month: "long",
  hour: "2-digit",
  minute: "2-digit",
});
const when = (value) => (value ? dateFmt.format(value) : "هنوز بررسی نشده");
const modes = {
  DIRECT: "اتصال مستقیم",
  POOYA_RELAY: "پویا با دستگاه · VU مستقیم",
  PULL_RELAY: "از طریق دستگاه",
};
const categories = { settings: "تنظیمات", account: "حساب", sync: "همگام‌سازی", system: "سیستم" };
const labels = {
  pooya_schedule: "برنامهٔ کلاس‌ها",
  pooya_food: "تغذیه",
  pooya_attendance: "حضور و غیاب",
  pooya_grades: "نمرات",
  vu: "تکالیف و درس‌ها",
};
const errors = {
  REOPEN: "نشست معتبر نیست. پنل رو از داخل گفت‌وگوی خصوصی ربات دوباره باز کن.",
  PAIR: "کد معتبر نیست یا زمانش تموم شده. روی دستگاه رله کد جدید بگیر.",
  CONFIRM: "نام کاربری عوض شده. قبل از ادامه، تغییر حساب و پاک شدن داده‌های قبلی رو تأیید کن.",
  AUTH_FAILED: "ورود تأیید نشد. نام کاربری و رمز رو بررسی کن. اطلاعات قبلی حفظ شده.",
  CAPTCHA: "دانشگاه کپچا خواسته. فعلاً ورود رو تکرار نکن.",
  HTTP_BLOCKED: "دانشگاه این اتصال رو نپذیرفت. روش اتصال رو بررسی کن.",
  INVALID: "فیلدها رو دوباره بررسی کن.",
  WAIT: "بین دو بررسی ورود یک دقیقه فاصله بذار.",
  STALE: "وضعیت حساب تغییر کرده. صفحه رو تازه کن.",
  BUSY: "یک عملیات در حال اجراست. کمی بعد دوباره امتحان کن.",
};
let bearer,
  state,
  filter = "all",
  currentTab,
  logSeq = 0,
  poll,
  saving = false;
const studentLaunch = new URLSearchParams(location.search).get("tab") === "student";
if (studentLaunch) {
  document.title = "دستیار دانشگاه فردوسی";
  $("notice").textContent = "در حال دریافت برنامهٔ دانشجویی…";
  if (telegram?.initData) {
    const preload = document.createElement("link");
    preload.rel = "modulepreload";
    preload.href = "./student.js";
    document.head.append(preload);
    for (const href of ["campus.svg", "robot.webp"]) {
      const image = document.createElement("link");
      image.rel = "preload";
      image.as = "image";
      image.href = href;
      document.head.append(image);
    }
  }
}
let student, firstName, expires, expiryTimer;
const theme = () =>
  (document.documentElement.dataset.theme =
    telegram?.colorScheme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"));
theme();
telegram?.onEvent("themeChanged", theme);
telegram?.ready();
telegram?.expand();
$("date").textContent = new Intl.DateTimeFormat("fa-IR", {
  weekday: "long",
  month: "long",
  day: "numeric",
  timeZone: "Asia/Tehran",
}).format(new Date());

function notice(text, bad = false) {
  $("notice").textContent = text;
  $("notice").hidden = !text;
  $("notice").classList.toggle("bad", bad);
  if (text) $("notice").scrollIntoView({ block: "nearest" });
}
function fail(error) {
  if (error.message === "REOPEN") {
    bearer = null;
    $("plannerCode").value = "";
    clearTimeout(expiryTimer);
    student?.destroy();
    student = null;
    $("student").hidden = true;
    $("management").hidden = false;
    telegram?.BackButton?.hide();
    clearTimeout(poll);
    $("app").hidden = true;
    $("change").reset();
  }
  if (error.message === "CONFIRM") $("switcher").open = true;
  notice(errors[error.message] || "درخواست کامل نشد. اتصال رو بررسی کن و صفحه رو تازه کن.", true);
}
async function api(path, body = {}) {
  const res = await fetch("/api/admin/" + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: "Bearer " + bearer } : {}) },
    cache: "no-store",
    redirect: "error",
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
function element(tag, text, cls) {
  const el = document.createElement(tag);
  if (text) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function line(parent, title, value) {
  const row = element("div", null, "line");
  row.append(element("span", title), element("span", value));
  $(parent).append(row);
}
function renderStatus() {
  const local = state.mode !== "DIRECT";
  const direct = state.mode !== "PULL_RELAY";
  $("identity").textContent = state.username || (direct ? "تنظیم نشده" : "روی دستگاه");
  $("mode").textContent = $("method").textContent = modes[state.mode];
  $("health").textContent = !state.active ? "متوقف" : state.blocked ? "نیاز به بررسی" : "فعال";
  $("lastChange").hidden = !!state.pending || state.lastEvent?.level !== "error";
  $("lastChange").textContent =
    state.lastEvent?.level === "error" ? state.lastEvent.title + " · " + when(state.lastEvent.at) : "";
  $("waiting").hidden = !state.pending;
  $("change").hidden = !!state.pending;
  $("pairing").hidden = !local || !!state.pending;
  $("deviceTitle").textContent = state.device ? "دستگاه متصل · تغییر دستگاه" : "اتصال دستگاه رله";
  $("pairing").open = local && !state.device;
  $("save").disabled = saving || (local && !state.device);
  $("explain").textContent =
    "رمز خود دانشگاه تغییر نمی‌کنه. " +
    (local
      ? state.device
        ? "ورود روی دستگاه رله هم بررسی می‌شه."
        : "اول دستگاه رله رو از بخش پایین وصل کن."
      : "ربات از این اطلاعات برای ورود به پویا و VU استفاده می‌کنه.");
  $("connections").replaceChildren();
  $("sync").replaceChildren();
  if (local) line("connections", "آخرین ارتباط دستگاه", when(state.heartbeat));
  line(
    "connections",
    "پویا",
    local
      ? when(
          Math.max(
            state.linked ? state.updated || 0 : 0,
            ...Object.entries(state.success)
              .filter(([k]) => k.startsWith("pooya_"))
              .map(([, v]) => v),
          ),
        )
      : when(state.sessions.pooya),
  );
  line(
    "connections",
    "سامانهٔ VU",
    when(
      direct ? Math.max(state.sessions.vu || 0, state.configured ? state.updated || 0 : 0) : state.success.vu,
    ),
  );
  for (const [key, name] of Object.entries(labels)) line("sync", name, when(state.success[key]));
  $("advice").textContent = state.blocked
    ? "از «تنظیم اتصال» علت توقف رو بررسی کن."
    : local && state.offline
      ? "دستگاه رله رو به اینترنت وصل کن و رله رو اجرا کن."
      : (direct && !state.configured) || (local && !state.linked)
        ? "برای مسیر فعلی، اطلاعات ورود رو دوباره در بخش حساب ثبت کن."
        : "";
  if (state.pending)
    $("expiry").textContent = "رله رو روشن نگه دار. تا " + when(state.pending.expires) + " فرصت تأیید هست.";
}

async function logs(append = false) {
  const seq = ++logSeq;
  const timeline = $("timeline");
  $("more").hidden = true;
  if (!append) timeline.replaceChildren(element("p", "دریافت گزارش‌ها…"));
  for (const el of document.querySelectorAll("[data-filter]"))
    el.setAttribute("aria-pressed", String(el.dataset.filter === filter));
  const data = await api("logs", { filter, offset: append ? timeline.childElementCount : 0 });
  if (seq !== logSeq) return;
  if (!append) timeline.replaceChildren();
  for (const event of data.events) {
    const entry = element("article", null, "entry " + event.level);
    const content = element("div");
    const label = event.level === "warn" ? "هشدار · " : event.level === "error" ? "خطا · " : "";
    content.append(
      element("strong", event.title),
      element("p", label + categories[event.category] + " · " + when(event.at)),
    );
    if (event.hint) content.append(element("p", event.hint, "hint"));
    entry.append(content);
    timeline.append(entry);
  }
  if (!timeline.childElementCount) timeline.append(element("p", "هنوز رویدادی در این بخش ثبت نشده."));
  $("more").hidden = !data.more;
}
function tab(id) {
  currentTab = ["account", "status", "logs"].includes(id) ? id : "account";
  for (const el of document.querySelectorAll("[data-tab]")) {
    const show = el.dataset.tab === currentTab;
    $(el.dataset.tab).hidden = !show;
    if (show) el.setAttribute("aria-current", "page");
    else el.removeAttribute("aria-current");
  }
  if (currentTab !== "account") {
    conceal();
    $("password").value = "";
    telegram?.BackButton?.show();
  } else if (studentLaunch) telegram?.BackButton?.show();
  else telegram?.BackButton?.hide();
  if (currentTab === "logs") logs().catch(fail);
}
async function refresh() {
  clearTimeout(poll);
  const old = state;
  state = await api("status");
  renderStatus();
  if (old?.pending && !state.pending) {
    if (old.pending.version === state.version) notice("ورود تأیید شد و حساب به‌روز شد.");
    else
      notice(
        state.lastEvent?.level === "error" ? state.lastEvent.title : "درخواست لغو شد یا زمانش به پایان رسید.",
        true,
      );
  }
  if (state.pending) poll = setTimeout(() => refresh().catch(fail), 8000);
  if (currentTab === "logs") await logs();
}
function conceal() {
  $("password").type = "password";
  $("reveal").setAttribute("aria-pressed", "false");
  $("reveal").setAttribute("aria-label", "نمایش رمز");
}
$("reveal").onclick = () => {
  if ($("password").type === "text") return conceal();
  $("password").type = "text";
  $("reveal").setAttribute("aria-pressed", "true");
  $("reveal").setAttribute("aria-label", "پنهان کردن رمز");
};
document.addEventListener("visibilitychange", () => {
  if (document.hidden) conceal();
});
for (const el of document.querySelectorAll("[data-tab]"))
  el.onclick = () => {
    notice("");
    tab(el.dataset.tab);
  };
for (const el of document.querySelectorAll("[data-filter]"))
  el.onclick = () => {
    filter = el.dataset.filter;
    logs().catch(fail);
  };
$("more").onclick = () => logs(true).catch(fail);
telegram?.BackButton?.onClick(() => {
  if (!$("student").hidden || !bearer) return;
  if (studentLaunch && currentTab === "account") showStudent();
  else tab("account");
});

function showStudent() {
  if (!bearer || !student) return;
  clearTimeout(poll);
  $("change").reset();
  $("pair").reset();
  conceal();
  notice("");
  $("management").hidden = true;
  $("student").hidden = false;
  student.open();
}
$("returnStudent").onclick = showStudent;
async function showManagement() {
  student.close();
  $("student").hidden = true;
  $("management").hidden = false;
  $("returnStudent").hidden = false;
  $("app").hidden = true;
  notice("در حال دریافت اطلاعات حساب…");
  try {
    await refresh();
    if (!bearer || !$("student").hidden) return;
    notice("");
    $("app").hidden = false;
    tab("account");
  } catch (error) {
    fail(error);
  }
}

$("change").onsubmit = async (event) => {
  event.preventDefault();
  if (saving) return;
  const credentials = { username: $("username").value.trim(), password: $("password").value };
  if (!credentials.username) return fail(new Error("INVALID"));
  const confirm = $("confirm").checked;
  if (
    confirm &&
    !window.confirm(
      "با تغییر نام کاربری، بعد از ورود موفق نمرات، درس‌ها و یادآورهای قبلی پاک می‌شن. ادامه می‌دی؟",
    )
  )
    return;
  saving = true;
  $("save").disabled = true;
  $("save").textContent = "در حال بررسی…";
  notice("");
  try {
    const { mode, version: previous, device } = state;
    const version = crypto.randomUUID();
    const body = { version, previous, mode, confirm };
    if (mode !== "DIRECT") {
      body.deviceId = device.id;
      body.envelope = await seal(device, version, credentials);
    }
    if (mode !== "PULL_RELAY") body.credentials = credentials;
    const result = await api("account", body);
    $("change").reset();
    $("switcher").open = false;
    notice(
      result.state === "waiting"
        ? "درخواست برای دستگاه فرستاده شد."
        : "ورود تأیید شد. اطلاعات جدید ذخیره شد.",
    );
    await refresh();
  } catch (err) {
    fail(err);
  } finally {
    conceal();
    $("password").value = "";
    $("save").textContent = "بررسی و ذخیره";
    saving = false;
    renderStatus();
  }
};
$("pair").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("pair", { code: $("code").value.trim().toLowerCase() });
    $("pair").reset();
    notice("دستگاه وصل شد. حالا اطلاعات ورود رو ثبت کن.");
    await refresh();
  } catch (err) {
    fail(err);
  }
};
$("cancel").onclick = async () => {
  try {
    await api("cancel", { version: state.pending.version });
    await refresh();
  } catch (err) {
    fail(err);
  }
};
async function start() {
  if (!telegram?.initData) throw new Error("REOPEN");
  if (!bearer) {
    const session = await api("session", { initData: telegram.initData });
    bearer = session.token;
    firstName = session.firstName;
    expires = Date.now() + 600000;
    expiryTimer = setTimeout(() => fail(new Error("REOPEN")), 600000);
  }
  if (studentLaunch) {
    const { createStudent } = await import("./student.js");
    if (!bearer) return;
    student ??= createStudent($("student"), firstName, () => api("student"), showManagement, fail);
    showStudent();
    return;
  }
  await refresh();
  $("app").hidden = false;
  notice("");
  tab(new URLSearchParams(location.search).get("tab"));
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && bearer && Date.now() >= expires) fail(new Error("REOPEN"));
});
$("refreshBtn").onclick = async () => {
  notice("");
  try {
    if (!bearer || $("app").hidden) await start();
    else await refresh();
  } catch (err) {
    fail(err);
  }
};
start().catch(fail);

async function managePlanner(action) {
  const field = $("plannerCode");
  field.value = "";
  field.hidden = true;
  $("plannerResult").textContent = "";
  $("issuePlanner").disabled = $("revokePlanner").disabled = true;
  try {
    const result = await api("planner-key", { action });
    if (!bearer) return;
    if (result.token) {
      field.value = location.origin + " " + result.token;
      field.hidden = false;
      field.select();
      $("plannerResult").textContent = "کل کد را کپی کن و در درس‌برگ ← دانشگاه ← اتصال به ربات وارد کن.";
    } else $("plannerResult").textContent = "دسترسی لغو شد.";
  } catch (error) { fail(error); }
  finally { $("issuePlanner").disabled = $("revokePlanner").disabled = false; }
}
$("issuePlanner").onclick = () => managePlanner("issue");
$("revokePlanner").onclick = () => managePlanner("revoke");
