"use client";
import { useState, useEffect, useRef, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import {
  House,
  CalendarDots,
  Notebook,
  ForkKnife,
  Books,
  GearSix,
  Clock,
  MapPin,
  ChalkboardTeacher,
  ArrowLeft,
  ArrowRight,
  CaretLeft,
  CheckCircle,
  Exam,
  UserCheck,
  CalendarBlank,
  WarningCircle,
  X,
  GraduationCap,
  ArrowClockwise,
  BowlFood,
  Tray,
  Info,
} from "@phosphor-icons/react";
import { applyTheme } from "./theme";
import styles from "./student.css";
const fa = (n) => String(n).replace(/\d/g, (d) => "۰۱۲۳۴۵۶۷۸۹"[d]);

const links = [
  ["today", "امروز", House],
  ["week", "برنامه", CalendarDots],
  ["todo", "تکالیف", Notebook],
  ["food", "تغذیه", ForkKnife],
  ["study", "درس‌ها", Books],
];
const titles = {
  week: "برنامهٔ هفته",
  todo: "تکالیف و آزمون‌ها",
  food: "سلف یاس",
  study: "درس‌های من",
  admin: "پنل مدیریت",
};

function IconButton({ label, icon: Icon, onClick }) {
  return (
    <button className="circle" aria-label={label} title={label} onClick={onClick}>
      <Icon size={23} />
    </button>
  );
}
function Switch({ labels, value, set }) {
  return (
    <div className="segments">
      {labels.map((name, i) => (
        <button key={name} aria-pressed={value === i} onClick={() => set(i)}>
          {name}
        </button>
      ))}
    </div>
  );
}
function Row({ icon: Icon, title, detail, tag, kind = "", open }) {
  return (
    <button className={"row " + kind} onClick={open}>
      <span className="tile">
        <Icon size={24} weight="duotone" />
      </span>
      <span className="grow">
        <strong>{title}</strong>
        <small>{detail}</small>
      </span>
      {tag && <span className="tag">{tag}</span>}
      <CaretLeft size={17} />
    </button>
  );
}

function Note({ text }) {
  return text ? (
    <p className="note">
      <Info />
      {text}
    </p>
  ) : null;
}
function Blank({ text }) {
  return (
    <div className="blank">
      <Tray size={44} weight="duotone" />
      {text}
    </div>
  );
}
function List({ rows, empty, children }) {
  return rows.length ? <div className="paper">{rows.map(children)}</div> : <Blank text={empty} />;
}
function Schedule({ show, data }) {
  const [index, setDay] = useState(data.today);
  const wk = Math.floor(index / 7),
    day = data.days[index],
    days = data.days.slice(wk * 7, wk * 7 + 7);
  return (
    <>
      <Switch labels={["این هفته", "هفتهٔ آینده"]} value={wk} set={(i) => setDay(i * 7 + (index % 7))} />
      <div className="days">
        {days.map((d, i) => (
          <button
            key={i}
            aria-pressed={day === d}
            aria-label={d.weekday + " " + d.date}
            onClick={() => setDay(wk * 7 + i)}
          >
            <span>{d.weekday[0]}</span>
            <b>{d.date.split(" ")[0]}</b>
          </button>
        ))}
      </div>
      <h2>
        {day.weekday}، {day.date} <small>هفتهٔ {day.parity}</small>
      </h2>
      <List rows={day.slots} empty="برای این روز کلاسی در فهرست نیست.">
        {(s, i) => (
          <Row
            key={i}
            icon={ChalkboardTeacher}
            title={s.name}
            detail={s.start + " تا " + s.end + "، " + s.place}
            open={() => show({ slot: s, day })}
          />
        )}
      </List>
      <button className="textlink centered" onClick={() => show({ days, wk })}>
        <CalendarBlank />
        نمایش کل هفته
      </button>
    </>
  );
}
function Todo({ show, data }) {
  const [done, setDone] = useState(0);
  return (
    <>
      <Switch labels={["در انتظار", "تحویل شده"]} value={done} set={setDone} />
      <h2>
        مهلت‌های پیش رو <small>سامانهٔ VU</small>
      </h2>
      <List rows={data.tasks.filter((t) => t.done === !!done)} empty="مهلت دیگری در این فهرست نیست.">
        {(t, i) => (
          <Row
            key={i}
            icon={done ? CheckCircle : t.type === "آزمون" ? Exam : Notebook}
            title={t.name}
            detail={t.course}
            tag={t.today ? "امروز" : t.date}
            kind={t.urgent && !done ? "urgent" : ""}
            open={() => show({ task: t })}
          />
        )}
      </List>
    </>
  );
}
function Food({ show, data }) {
  const [wk, setWeek] = useState(0);
  return (
    <>
      <Switch labels={["این هفته", "هفتهٔ آینده"]} value={wk} set={setWeek} />
      <h2>
        منوی ناهار <small>پویا</small>
      </h2>
      <List
        rows={data.days.slice(wk * 7, wk * 7 + 7).filter((d) => d.meal)}
        empty="برای این هفته منو یا رزروی دریافت نشده."
      >
        {(d) => (
          <Row
            key={d.date}
            icon={BowlFood}
            title={d.meal.reserved || d.meal.options[0]}
            detail={d.weekday + "، " + d.date}
            tag={d.meal.reserved ? "رزرو شده" : "بدون رزرو"}
            kind={d.meal.reserved ? "" : "neutral"}
            open={() => show({ day: d })}
          />
        )}
      </List>
    </>
  );
}
function Study({ section, setSection, show, data }) {
  const { limit } = data;
  return (
    <>
      <Switch labels={["نمرات", "حضور و غیاب"]} value={section} set={setSection} />
      <h2>
        {section ? "تعداد غیبت‌ها" : "ریز نمرات"}
        <small>{section ? "حد هشدار " + fa(limit) + " جلسه" : "پویا"}</small>
      </h2>
      <List rows={section ? data.attendance : data.grades} empty="هنوز اطلاعاتی ثبت نشده.">
        {(c, i) => (
          <Row
            key={i}
            icon={section ? UserCheck : Exam}
            title={c.name}
            detail={section ? fa(c.total) + " جلسه" : c.teacher}
            tag={section ? fa(c.count) + " غیبت" : fa(c.grades.length) + " مورد"}
            kind={section && c.count >= limit - 1 ? "urgent" : ""}
            open={() => show({ course: c, section, limit })}
          />
        )}
      </List>
      {section === 1 &&
        data.attendance
          .filter((c) => c.count >= limit - 1)
          .map((c, i) => (
            <p key={i} className="note">
              <WarningCircle size={20} />
              {c.name}، {c.count >= limit ? "به حد هشدار رسیده‌ای." : "یک غیبت تا حد هشدار باقی مانده."}
            </p>
          ))}
    </>
  );
}
function Today({ go, show, data }) {
  const { minute } = data,
    day = data.days[data.today];
  const [next, ...later] = day.slots.filter((s) => s.until > minute);
  const near = data.attendance.filter((c) => c.count >= data.limit - 1).length;
  const events = later.map((slot) => [
    slot.from,
    ChalkboardTeacher,
    slot.name,
    slot.place,
    "lesson",
    { slot, day },
  ]);
  // Pooya provides a meal, not a pickup time. Order lunch around noon without claiming an exact time.
  if (!data.notes.food || day.meal)
    events.push([null, ForkKnife, day.meal?.reserved || "ناهار رزرو نکردی", "سلف یاس", "meal", { day }]);
  for (const task of data.tasks.filter((t) => !t.done && t.urgent))
    events.push([
      task.minute + (task.today ? 0 : 1440),
      Notebook,
      task.name,
      task.today ? "مهلت تحویل در VU" : "فردا در VU",
      "task",
      { task },
    ]);
  events.sort((a, b) => (a[0] ?? 720) - (b[0] ?? 720));
  return (
    <>
      {next ? (
        <section className="hero" aria-label="کلاس بعدی">
          <img src="campus.svg" alt="" className="campus" />
          <div className="countdown">
            <Clock size={18} weight="bold" />
            {next.from > minute ? fa(next.from - minute) + " دقیقه تا کلاس بعدی" : "کلاس در حال برگزاری"}
          </div>
          <h2>{next.name}</h2>
          <div className="hero-line">
            <CalendarBlank />
            {next.start} تا {next.end}
          </div>
          <div className="hero-line">
            <MapPin />
            {next.place}
          </div>
          <button className="primary" onClick={() => show({ slot: next, day })}>
            جزئیات کلاس <ArrowLeft size={18} weight="bold" />
          </button>
        </section>
      ) : (
        <section className="hero compact">
          <img src="campus.svg" className="campus" alt="" />
          <h2>
            {data.notes.week && !day.slots.length
              ? "برنامهٔ امروز"
              : day.slots.length
                ? "کلاس‌های امروز تمام شد"
                : "امروز کلاس نداری"}
          </h2>
          <button className="primary" onClick={() => go("week")}>
            برنامهٔ هفته <ArrowLeft />
          </button>
        </section>
      )}
      {Array.from(new Set(["week", "food", "todoWarning"].map((k) => data.notes[k]).filter(Boolean))).map((text) => (
        <Note key={text} text={text} />
      ))}
      <h2>
        برنامهٔ پیش رو
        {next && (
          <button className="textlink" onClick={() => go("week")}>
            برنامهٔ هفته
            <CaretLeft size={15} weight="bold" />
          </button>
        )}
      </h2>
      {events.length ? (
        <section className="timeline">
          {events.map(([minutes, Icon, title, detail, key, item], i) => (
            <button key={i} className={"event " + key} onClick={() => show(item)}>
              <time dir="ltr">
                {minutes === null
                  ? "ناهار"
                  : fa(
                      String(Math.floor(minutes / 60) % 24).padStart(2, "0") +
                        ":" +
                        String(minutes % 60).padStart(2, "0"),
                    )}
              </time>
              <span className="track">
                <span className="tile">
                  <Icon weight="duotone" size={23} />
                </span>
              </span>
              <span className="grow">
                <strong>{title}</strong>
                <small>
                  {detail}
                  {key === "meal" && item.day.meal?.reserved && (
                    <span className="reserved">
                      <CheckCircle weight="fill" size={15} />
                      رزرو شده
                    </span>
                  )}
                </small>
              </span>
              <CaretLeft size={16} />
            </button>
          ))}
        </section>
      ) : (
        <Blank text="رویداد دیگری برای امروز ثبت نشده." />
      )}
      <h2>وضعیت درسی</h2>
      <div className="summary">
        <button onClick={() => go("study", 0)}>
          <Exam weight="duotone" />
          <span>
            <strong>نمرات</strong>
            <small>{data.grades.length ? fa(data.grades.length) + " درس" : "مشاهده"}</small>
          </span>
          <CaretLeft />
        </button>
        <button onClick={() => go("study", 1)}>
          <UserCheck weight="duotone" />
          <span>
            <strong>حضور و غیاب</strong>
            <small className={near ? "warning" : ""}>{near ? fa(near) + " هشدار" : "مشاهده"}</small>
          </span>
          <CaretLeft />
        </button>
      </div>
    </>
  );
}
function Facts({ pairs }) {
  return (
    <dl>
      {pairs.map(([k, v], i) => (
        <div key={k + i}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
function Detail({ item, close, go }) {
  const ref = useRef();
  useEffect(() => {
    const dialog = ref.current;
    dialog.showModal();
    return () => dialog.close();
  }, []);

  const { slot: s, task: t, course: c, section, day, days, wk, limit } = item;
  let title, info, icon, action;
  if (s) {
    title = s.name;
    icon = ChalkboardTeacher;
    info = (
      <Facts
        pairs={[
          ["روز", day.weekday + "، " + day.date],
          ["ساعت", s.start + " تا " + s.end],
          ["محل کلاس", s.place],
          ["مدرس", s.teacher || "نامشخص"],
        ]}
      />
    );
    action = ["برنامهٔ هفته", "week"];
  } else if (day) {
    title = day.weekday + "، " + day.date;
    icon = ForkKnife;
    info = (
      <Facts
        pairs={[
          ["وعده", "ناهار سلف یاس"],
          ...(day.meal?.options || []).map((name, i) => ["غذای " + fa(i + 1), name]),
          ["رزرو شما", day.meal?.reserved || "رزرو نشده"],
        ]}
      />
    );
    action = ["منوی سلف", "food"];
  } else if (t) {
    title = t.name;
    icon = Notebook;
    info = (
      <>
        <Facts
          pairs={[
            ["درس", t.course],
            ["نوع فعالیت", t.type],
            ...(t.opens ? [["شروع آزمون", t.opens]] : []),
            ["مهلت", t.deadline],
            ["وضعیت در VU", t.status],
            ...(!t.done ? [["فرصت باقی‌مانده", t.remaining]] : []),
          ]}
        />
        <div className="actions">
          {t.url && (
            <a target="_blank" rel="noopener noreferrer" href={t.url}>
              باز کردن در VU
            </a>
          )}
          <a target="_blank" rel="noopener noreferrer" href={t.calendar}>
            تقویم گوگل
          </a>
        </div>
      </>
    );
    action = ["همهٔ تکالیف", "todo"];
  } else if (c) {
    title = c.name;
    icon = GraduationCap;
    info = (
      <Facts
        pairs={
          section
            ? [
                ["تعداد جلسات", fa(c.total)],
                ["تعداد غیبت", fa(c.count)],
                ["تاریخ غیبت", c.dates.join("، ") || (c.count ? "نامشخص" : "غیبت نداری")],
                ["حد هشدار", fa(limit) + " جلسه"],
              ]
            : [["مدرس", c.teacher || "نامشخص"], ...c.grades]
        }
      />
    );
  } else {
    title = wk ? "هفتهٔ آینده" : "این هفته";
    icon = CalendarDots;
    info = (
      <Facts
        pairs={days.map((d) => [
          d.weekday,
          d.slots.length
            ? d.slots.map((s, i) => (
                <div key={i}>
                  {s.start} {s.name}
                </div>
              ))
            : "بدون کلاس",
        ])}
      />
    );
  }
  const Icon = icon;
  return (
    <dialog
      ref={ref}
      aria-labelledby="detail-title"
      onCancel={close}
      onClick={(e) => {
        if (e.target === ref.current) close();
      }}
    >
      <article>
        <div className="sheet-top">
          <span className="tile">
            <Icon size={26} weight="duotone" />
          </span>
          <IconButton icon={X} label="بستن" onClick={close} />
        </div>
        <h2 id="detail-title">{title}</h2>
        {info}
        {action && item.home ? (
          <button className="primary full" onClick={() => go(action[1])}>
            {action[0]}
            <ArrowLeft />
          </button>
        ) : (
          <button className="primary full" onClick={close}>
            بازگشت
          </button>
        )}
      </article>
    </dialog>
  );
}

function App({ name, load, manage, fail }) {
  const [screen, setScreen] = useState("today"),
    [section, setSection] = useState(0),
    [item, show] = useState(null);
  const [data, setData] = useState(null),
    [busy, setBusy] = useState(true),
    [error, setError] = useState("");
  const home = screen === "today";
  const active = useRef(true),
    pending = useRef(false);
  async function refresh() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const result = await load();
      if (active.current) setData(result);
    } catch (err) {
      if (!active.current) return;
      if (err.message === "REOPEN") fail(err);
      else setError("دریافت اطلاعات ممکن نشد. اتصال را بررسی کن و دوباره تلاش کن.");
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }
  useEffect(() => {
    refresh();
    const update = () => {
      if (!document.hidden) refresh();
    };
    const timer = setInterval(update, 60000);
    document.addEventListener("visibilitychange", update);
    return () => {
      active.current = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  function go(target, n = 0) {
    if (target === "study") setSection(n);
    setScreen(target);
    show(null);
  }
  const back = () => (item ? show(null) : go("today"));
  useEffect(() => {
    const button = window.Telegram?.WebApp?.BackButton;
    if (!button) return;
    if (home && !item) button.hide();
    else button.show();
    button.onClick(back);
    return () => button.offClick(back);
  }, [home, item]);
  useLayoutEffect(() => {
    window.scrollTo(0, 0);
  }, [screen]);
  const note = screen === "study" ? (section ? "attendance" : "grades") : screen;
  return (
    <div className="phone">
      <header>
        {home ? (
          <>
            <img className="logo" src="robot.webp" width="48" height="48" alt="دستیار دانشگاه فردوسی" />
            <div className="grow">
              <h1>سلام{name && "، " + name}!</h1>
              <small>{data?.date || "\u00a0"}</small>
            </div>
          </>
        ) : (
          <>
            <IconButton label="بازگشت" icon={ArrowRight} onClick={back} />
            <h1 className="grow">{titles[screen]}</h1>
          </>
        )}
        <IconButton label="مدیریت" icon={GearSix} onClick={manage} />
      </header>
      <main key={screen}>
        <div role="status">
          <Note text={error} />
        </div>
        {!data && busy && (
          <div aria-label="در حال دریافت" aria-busy="true">
            <div className="skeleton" />
            <div className="skeleton" />
            <div className="skeleton" />
          </div>
        )}
        {data && (
          <>
            <Note text={data.warning} />
            <Note text={data.notes[note]} />
            {home && <Today data={data} go={go} show={(value) => show({ ...value, home: true })} />}
            {screen === "week" && <Schedule data={data} show={show} />}
            {screen === "todo" && <Todo data={data} show={show} />}
            {screen === "food" && <Food data={data} show={show} />}
            {screen === "study" && (
              <Study data={data} section={section} setSection={setSection} show={show} />
            )}
          </>
        )}
        {(data || error) && (
          <footer>
            <button disabled={busy} aria-live="polite" onClick={refresh}>
              <ArrowClockwise size={16} />
              {busy ? "در حال تازه‌سازی…" : error ? "تلاش دوباره" : "تازه‌سازی"}
            </button>
            {data?.latest && screen !== "todo" && <span>آخرین دریافت ربات {data.latest}</span>}
          </footer>
        )}
      </main>
      {data && (
        <nav aria-label="بخش‌های دانشجویی">
          {links.map(([id, label, Icon]) => (
            <button key={id} aria-current={screen === id ? "page" : undefined} onClick={() => go(id)}>
              <Icon weight={screen === id ? "fill" : "regular"} size={25} />
              {label}
            </button>
          ))}
        </nav>
      )}
      {item && <Detail item={item} close={() => show(null)} go={go} />}
    </div>
  );
}

export function createStudent(host, name, load, manage, fail) {
  const shadow = host.shadowRoot || host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = styles;
  const node = document.createElement("div");
  shadow.replaceChildren(style, node);
  const root = createRoot(node);
  const theme = () => applyTheme(host);
  const telegram = window.Telegram?.WebApp;
  telegram?.onEvent("themeChanged", theme);
  return {
    open() {
      theme();
      root.render(<App name={name} load={load} manage={manage} fail={fail} />);
    },
    close() {
      root.render(null);
    },
    destroy() {
      telegram?.offEvent("themeChanged", theme);
      root.unmount();
      shadow.replaceChildren();
    },
  };
}
