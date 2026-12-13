# راهنمای اجرای رابط آی‌پی ایران (Pull-Relay Agent)

اگر دسترسی سرورهای کلودفلر به پورتال‌های دانشگاه فردوسی مشهد (`pooya.um.ac.ir` یا `vu.um.ac.ir`) مسدود شود یا با کپچا مواجه شود، می‌توانید ربات را روی حالت `PULL_RELAY` بگذارید و این ایجنت سبک را روی سیستم شخصی (ویندوز) یا گوشی اندرویدی (Termux) با اینترنت ایران اجرا کنید.

در این معماری:
- نام کاربری و رمز عبور شما (`UM_USERNAME` و `UM_PASSWORD`) و کوکی‌های نشست **فقط به‌صورت محلی** روی دستگاه شما باقی می‌مانند و هرگز به Worker ارسال یا در لاگ‌ها چاپ نمی‌شوند.
- کوکی‌های نشست با کلید AES-256-GCM به‌صورت رمزنگاری‌شده در فایل `relay/session.enc.json` ذخیره می‌شوند.
- تمام درخواست‌ها به Worker با امضای HMAC-SHA256 (`X-Relay-Timestamp`, `X-Relay-Nonce`, `X-Relay-Signature`) احراز هویت می‌شوند.

---

## ۱. ساخت فایل تنظیمات (`relay/.env`)

فایل `relay/.env` در `.gitignore` قرار دارد و نباید هرگز در گیت کامیت شود. یک فایل به نام `relay/.env` با محتوای زیر بسازید:

```env
WORKER_BASE_URL=https://fum-portal-bot.YOUR-SUBDOMAIN.workers.dev
RELAY_AUTH_SECRET=همان_مقدار_RELAY_AUTH_SECRET_که_در_کلودفلر_ثبت_کرده‌اید
UM_USERNAME=شماره_دانشجویی_یا_کد_ملی
UM_PASSWORD=رمز_عبور_پورتال
RELAY_POLL_INTERVAL_MS=60000
```

> **نکته اختیاری:** در صورت نیاز می‌توانید `RELAY_SESSION_FILE` (مسیر فایل کوکی رمزنگاری‌شده، پیش‌فرض `relay/session.enc.json`) و `RELAY_SESSION_ENC_KEY` (کلید ۳۲ بایتی Base64؛ اگر تنظیم نشود از SHA-256 مقدار `RELAY_AUTH_SECRET` مشتق می‌شود) را نیز اضافه کنید.

---

## ۲. اجرا روی ویندوز (Windows PC)

### اجرای دستی
در پوشه ریشه پروژه دستور زیر را اجرا کنید:

```powershell
npm install
npm run relay
```

### اجرای خودکار در پس‌زمینه با Windows Task Scheduler
برای اینکه ایجنت بعد از روشن شدن ویندوز به‌صورت خودکار و بدون پنجره مزاحم اجرا شود:

1. برنامه **Task Scheduler** را باز کنید و **Create Task...** را بزنید.
2. در تب **General**: یک نام (مثلاً `FUM Portal Relay`) وارد کنید و گزینه **Run whether user is logged on or not** (یا **Run only when user is logged on** با **Hidden**) را انتخاب کنید.
3. در تب **Triggers**: روی **New...** بزنید و **At log on** (یا **At startup**) را انتخاب کنید.
4. در تب **Actions**:
   - **Program/script**: مسیر `powershell.exe`
   - **Add arguments**:
     ```text
     -NoProfile -WindowStyle Hidden -Command "Set-Location 'E:\University\Portal bot'; npm run relay"
     ```
   - **Start in**: مسیر ریشه پروژه (مثلاً `E:\University\Portal bot`)
5. در تب **Settings**: تیک **If the task fails, restart every: 1 minute** را بزنید و گزینه توقف خودکار بعد از ۳ روز را خاموش کنید.

---

## ۳. اجرا روی گوشی اندروید (Termux)

برای اجرای ۲۴ ساعته روی یک گوشی اندرویدی متصل به اینترنت ایران:

1. برنامه **Termux** را از F-Droid یا GitHub نصب کنید.
2. بسته‌های لازم را نصب و پروژه را کلون کنید:

```bash
pkg update && pkg upgrade -y
pkg install -y nodejs-lts git
git clone <آدرس_مخزن_شما> fum-portal-bot
cd fum-portal-bot
npm install
```

3. فایل `relay/.env` را بسازید (مثلاً با `nano relay/.env`) و مقادیر بخش ۱ را داخل آن قرار دهید.
4. برای جلوگیری از خوابیدن پردازنده در پس‌زمینه، Wake Lock را فعال کنید و ایجنت را داخل یک حلقه یا `tmux` اجرا کنید:

```bash
termux-wake-lock
npm run relay
```

> **پیشنهاد:** در تنظیمات باتری اندروید، بهینه سازی مصرف باتری (Battery Optimization) را برای برنامه Termux روی حالت **Unrestricted / بدون محدودیت** قرار دهید تا سیستم‌عامل فرآیند را نبندد. برای اجرای پایدارتر می‌توانید از `pkg install tmux` استفاده کنید.

---

## ۴. نکته مهم درباره اختلال دامنه‌های `*.workers.dev` در ایران

روی برخی اینترنت‌های همراه یا خانگی ایران، دامنه پیش‌فرض `*.workers.dev` ممکن است با کندی یا اختلال (Throttling/Filtering) مواجه شود. در این حالت:
- یک دامنه شخصی (Custom Domain) روی Cloudflare DNS متصل به Worker تنظیم کنید (مثلاً `https://bot.yourdomain.ir`)؛
- سپس مقدار `WORKER_BASE_URL` را در `relay/.env` به همان دامنه شخصی تغییر دهید تا ارتباط ایجنت با Worker پایدار بماند.
