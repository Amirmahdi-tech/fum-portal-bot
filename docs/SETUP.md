# راهنمای گام‌به‌گام راه‌اندازی، دیپلوی و کالیبراسیون دستیار هوشمند دانشگاه فردوسی (FUM Portal Bot)

این راهنما تمام مراحل راه‌اندازی رایگان ربات تلگرامی **پویا + VU** روی **Cloudflare Workers + D1** (با هزینهٔ صفر دلار در پلن رایگان) و همچنین حالت پشتیبان آی‌پی ایران (`PULL_RELAY`) را توضیح می‌دهد.

---

## به‌روزرسانی ربات شخصی و پنل تلگرام

### مینی‌اپ دانشجویی

از ریشهٔ پروژه با `npm ci` وابستگی‌ها را نصب کن. Wrangler هنگام اجرای محلی و انتشار، با `npm run build:student` رابط را از پوشهٔ `miniapp` می‌سازد. فایل تولیدشدهٔ `public/admin/student.js` در گیت ذخیره نمی‌شود. در یک نصب قدیمی، پیش از انتشار Worker مهاجرت‌های بخش بعد را اعمال کن.

پس از انتشار در چت خصوصی مالک، `/menu` یا `/start` را بفرست و «باز کردن مینی‌اپ» را بزن. دکمه‌های چت قبلی هم در دسترس‌اند. چرخ‌دنده پنل حساب، گزارش‌ها و اتصال را در همان نشست باز می‌کند. لینک مستقیم `/admin/?tab=student` در مرورگر عادی مجوز دسترسی نمی‌دهد.

مینی‌اپ آخرین داده‌های ذخیره‌شده را از `/api/admin/student` می‌خواند. تازه‌سازی صفحهٔ دانشجویی اطلاعات ذخیره‌شده را دوباره می‌خواند. برای دریافت از دانشگاه در چت به «مدیریت» و «همگام‌سازی» برو. رزرو غذا و تحویل تکلیف در مینی‌اپ انجام نمی‌شوند. برای تکلیف، لینک فعالیت VU و تقویم گوگل در جزئیات آن قرار دارد.

برای تست رابط با داده‌های آزمایشی و بدون اتصال به دانشگاه، پس از نصب Chrome دستور `npm run test:student` را اجرا کن. با تغییر تم تلگرام، حالت روشن یا تیره و رنگ دکمهٔ اصلی را بررسی کن. یکان بخ فقط در صورت نصب روی دستگاه استفاده می‌شود. فونت جایگزین وزیرمتن است.

برای نصب موجود، یک بار مهاجرت‌های D1 را قبل از انتشار Worker اجرا کنید. فایل‌های `public/admin` از همان دامنهٔ HTTPS وبهوک سرو می‌شوند. نیازی به سایت یا سرور دوم نیست. ابتدا خروجی آزمایشی را بررسی کنید.

```powershell
npm run typecheck
npm test
npx wrangler deploy --dry-run
```

برای انتشار روی حساب خودتان پس از تهیهٔ پشتیبان از دیتابیس، دستورهای زیر را به ترتیب اجرا کنید.

```powershell
npx wrangler d1 migrations apply fum-portal-bot-db --remote
npm run deploy
```

اگر رله دارید، آن را هم با کد جدید راه‌اندازی کنید. پیش از جفت‌سازی، کارهای عادی با تنظیمات نسخهٔ قبلی ادامه دارند. وبهوک باید مستقیماً به دامنهٔ Worker یا دامنه‌ای متصل باشد که مسیرهای `/admin/` و `/api/admin/` همین Worker را هم ارائه می‌کند.

### استفاده

- از چت خصوصی مالک، `/start` یا `/menu` را باز کنید. «تازه‌سازی» خلاصه را از دیتابیس دوباره می‌خواند. برای دریافت از دانشگاه به «مدیریت ← همگام‌سازی» بروید. `/help` فهرست دستورها را نشان می‌دهد.
- از «مدیریت ← یادآورها ← زمان یادآور کلاس» زمان دلخواه را انتخاب کنید. پیش‌فرض ۱۵ دقیقه است. بررسی هر پنج دقیقه انجام می‌شود. ربات در ساعات سکوت و هنگام توقف پیام کلاس نمی‌فرستد. وقتی زوج یا فرد بودن هفته معلوم نیست، فقط کلاس‌های ثابت یادآوری می‌شوند.
- از `/admin` وارد «حساب دانشگاه»، «گزارش فعالیت» یا «وضعیت اتصال» شوید. پنل فقط با امضای معتبر تلگرام و شناسهٔ عددی مالک باز می‌شود. باز کردن مستقیم لینک در مرورگر یا بارگذاری مجدد با همان امضا امکان ورود نمی‌دهد. پس از ده دقیقه از چت دوباره وارد شوید.
- برای تغییر نام کاربری یا رمز، هر دو مقدار را داخل فرم وارد کنید. رمز را در چت نفرستید. تغییر نام کاربری مستلزم تأیید جداگانه است. داده‌های قبلی فقط پس از تأیید و موفقیت ورود پاک می‌شوند. تغییر رمز با همان نام کاربری، سوابق را حفظ می‌کند. اگر بعد از تغییر مسیر اتصال هویت قبلی قابل مقایسه نباشد، پیش از جایگزینی حساب هشدار پاک شدن سوابق نمایش داده می‌شود.
- در حالت مستقیم، ورود آزمایشی از VU انجام می‌شود. در حالت رله، پویا روی دستگاه بررسی می‌شود. در حالت ترکیبی هر دو تأیید لازم است. ورود ناموفق خودکار تکرار نمی‌شود. بین دو درخواست یک دقیقه فاصله بگذارید. پس از حل علت توقف، مدارشکن را از «تنظیم اتصال» به صورت دستی بازنشانی کنید.
- کلید `SESSION_ENC_KEY` را در خارج از دیتابیس نگه دارید. پس از تغییر موفق، نسخهٔ رمزنگاری‌شدهٔ اطلاعات اولویت دارد. تغییر Secrets قبلی به‌تنهایی آن را عوض نمی‌کند. تغییر مسیر ممکن است به ثبت دوبارهٔ اطلاعات در پنل نیاز داشته باشد. به نسخهٔ قدیمی Worker یا رله با تنظیمات ورود قدیمی برنگردید.
- در گزارش‌ها حداکثر ۵۰۰ رویداد تا ۳۰ روز نگهداری می‌شود. زمان آخرین دریافت موفق هر بخش از اجرای نسخهٔ جدید به بعد ثبت می‌شود. آمار قبلی ممکن است تا اولین همگام‌سازی تازه زمان نداشته باشد.

## پیش‌نیازها

1. **Node.js نسخه ۲۰ یا بالاتر** (`node -v`) و نصب وابستگی‌های پروژه:
   ```powershell
   npm install
   ```
2. **اکانت رایگان Cloudflare** (بدون نیاز به کارت بانکی برای پلن رایگان Workers و D1) و ورود با Wrangler:
   ```powershell
   npx wrangler login
   ```
3. **ساخت ربات تلگرام از `@BotFather`:**
   - به `@BotFather` پیام `/newbot` بدهید و توکن ربات (`TG_BOT_TOKEN`) را دریافت کنید.
   - برای منوی دستورات راحت‌تر، می‌توانید `/setcommands` را در `@BotFather` با لیست زیر تنظیم کنید:
     ```text
     start - خلاصهٔ روز و منوی اصلی
     menu - خانه
     help - راهنمای دستورها
     today - برنامه امروز، ناهار سلف یاس و مهلت‌های ۲۴ ساعت آینده
     schedule - برنامه کلاسی هفته جاری / هفته آینده
     food - وضعیت رزرو و منوی ناهار سلف یاس
     grades - ریز نمرات مستمر پویا
     attendance - آمار غیبت‌ها و هشدار سقف مجاز
     deadlines - مهلت تکالیف و آزمون‌های VU
     admin - پنل مدیریت و همگام‌سازی دستی
     ```
4. **دریافت آیدی عددی تلگرام (`ALLOWED_CHAT_ID`):**
   - به رباتی مثل `@userinfobot` پیام بدهید تا آیدی عددی شما (مثلاً `123456789`) نمایش داده شود. این ربات **تک‌کاربره** است و فقط به همین آیدی پاسخ می‌دهد.

---

## گام ۰: تست یک‌باره دسترسی آی‌پی کلادفلر به سرورهای دانشگاه (اختیاری ولی توصیه‌شده)

پیش از انتخاب بین حالت مستقیم (`DIRECT`) و رابط آی‌پی ایران (`PULL_RELAY`)، با Worker موقتِ آماده در `scripts/wrangler.spike.jsonc` بررسی کنید که آیا آی‌پی‌های Cloudflare از سمت `pooya.um.ac.ir`، `vu.um.ac.ir` و `oauth.um.ac.ir` مسدود یا درگیر کپچا می‌شوند یا خیر:

1. Worker تست را دیپلوی و یک کلید موقت برایش ثبت کنید:
   ```powershell
   npx wrangler deploy --config scripts/wrangler.spike.jsonc
   npx wrangler secret put SPIKE_SECRET --config scripts/wrangler.spike.jsonc
   ```
2. با یک درخواست `POST /probe` وضعیت دسترسی را بسنجید (ابتدا بدون نام کاربری/رمز، و در صورت نیاز با ارسال `X-Test-User` و `X-Test-Pass` در هدر، بدون هیچ‌گونه ذخیره‌سازی):
   ```powershell
   Invoke-RestMethod -Method Post `
     -Uri "https://fum-reachability-spike.<YOUR-SUBDOMAIN>.workers.dev/probe" `
     -Headers @{ "X-Spike-Secret" = "<SPIKE_SECRET>" }
   ```
3. خروجی JSON شامل `recommendedMode` (`"DIRECT"` یا `"PULL_RELAY"`)، `captchaTriggered` و `ipBlocked` است:
   - اگر `recommendedMode` برابر `"DIRECT"` بود: سرورهای کلادفلر بدون کپچا و بلاک متصل می‌شوند.
   - اگر `captchaTriggered: true` یا `ipBlocked: true` بود: از حالت `PULL_RELAY` استفاده کنید (گام ۲ و گام ۵).
4. **بلافاصله بعد از تست، Worker موقت را حذف کنید:**
   ```powershell
   npx wrangler delete --config scripts/wrangler.spike.jsonc
   ```

---

## گام ۱: ساخت دیتابیس رایگان Cloudflare D1 و اجرای مایگریشن‌ها

1. دیتابیس D1 را بسازید:
   ```powershell
   npx wrangler d1 create fum-portal-bot-db
   ```
2. مقدار `database_id` چاپ‌شده در خروجی را کپی کنید و در فایل [`wrangler.jsonc`](../wrangler.jsonc) جایگزین مقدار پیش‌فرض `00000000-0000-0000-0000-000000000000` کنید:
   ```jsonc
   "d1_databases": [
     {
       "binding": "DB",
       "database_name": "fum-portal-bot-db",
       "database_id": "<DATABASE_ID_واقعی_شما>",
       "migrations_dir": "migrations"
     }
   ]
   ```
3. ساختار جداول (۲۱ جدول) را روی دیتابیس آنلاین اعمال کنید:
   ```powershell
   npx wrangler d1 migrations apply fum-portal-bot-db --remote
   ```

---

## گام ۲: تولید کلیدهای امن و ثبت Secrets روی Cloudflare

### ۱. تولید ۳ کلید تصادفی امن با یک دستور Node.js
در PowerShell دستور زیر را اجرا کنید تا کلید ۳۲ بایتی AES-GCM (`SESSION_ENC_KEY`) و دو کلید رمز تصادفی برای وبهوک تلگرام و رابط Pull-Relay ساخته شوند:

```powershell
node -e "const c=require('crypto'); console.log('SESSION_ENC_KEY=' + c.randomBytes(32).toString('base64')); console.log('TG_WEBHOOK_SECRET=' + c.randomBytes(32).toString('hex')); console.log('RELAY_AUTH_SECRET=' + c.randomBytes(32).toString('hex'));"
```

> مقادیر چاپ‌شده را در یک محل امن (مثل Password Manager) نگه دارید؛ مقدار `RELAY_AUTH_SECRET` را در گام ۵ برای تنظیم رله محلی لازم دارید.

### ۲. ثبت Secretها در Cloudflare Worker
دستورات زیر را اجرا و مقدار هر متغیر را وارد کنید:

```powershell
npx wrangler secret put TG_BOT_TOKEN
npx wrangler secret put TG_WEBHOOK_SECRET
npx wrangler secret put ALLOWED_CHAT_ID
npx wrangler secret put SESSION_ENC_KEY
npx wrangler secret put RELAY_AUTH_SECRET
```

**نکته امنیتی بسیار مهم درباره `UM_USERNAME` و `UM_PASSWORD`:**
- برای ورود اولیه در حالت **`DIRECT`** یا **`POOYA_RELAY`** این دو را روی Cloudflare ثبت کنید:
  ```powershell
  npx wrangler secret put UM_USERNAME
  npx wrangler secret put UM_PASSWORD
  ```
- اگر از حالت **`PULL_RELAY`** استفاده می‌کنید، **هیچ نیازی به ثبت `UM_USERNAME` و `UM_PASSWORD` روی کلادفلر نیست**؛ نام کاربری و رمز عبور فقط روی سیستم شخصی/گوشی خودتان در `relay/.env` نگهداری می‌شوند.

---

## گام ۳: دیپلوی رایگان Worker و ست‌کردن Webhook تلگرام

1. پروژه را بیلد و دیپلوی کنید:
   ```powershell
   npm run deploy
   ```
   پس از پایان، آدرس Worker شما (مثلاً `https://fum-portal-bot.<YOUR-SUBDOMAIN>.workers.dev`) نمایش داده می‌شود.

2. سلامت Worker را بررسی کنید:
   ```powershell
   Invoke-RestMethod "https://fum-portal-bot.<YOUR-SUBDOMAIN>.workers.dev/health"
   ```
   باید پاسخ `{"ok": true}` بگیرید.

3. وبهوک تلگرام را همراه با `secret_token` (دقیقاً برابر با `TG_WEBHOOK_SECRET`) ثبت کنید:
   ```powershell
   $botToken = "<TG_BOT_TOKEN>"
   $workerUrl = "https://fum-portal-bot.<YOUR-SUBDOMAIN>.workers.dev/telegram/webhook"
   $webhookSecret = "<TG_WEBHOOK_SECRET>"

   Invoke-RestMethod -Method Post `
     -Uri "https://api.telegram.org/bot$botToken/setWebhook" `
     -ContentType "application/json" `
     -Body (@{ url = $workerUrl; secret_token = $webhookSecret } | ConvertTo-Json)
   ```
   پاسخ تلگرام باید `"ok": true` باشد.

---

## گام ۴: کالیبره‌کردن آدرس‌های تغذیه و حضوروغیاب پویا

آدرس صفحات برنامه هفتگی (`ShowStSchedule.php`) و ریز نمرات (`GradeItems.php`) در پویا استانداردند، اما در برخی دانشکده‌ها یا نسخه‌های پویا ممکن است آدرس یا خروجی صفحات **برنامه غذایی / رزروهای سلف** و **حضور و غیاب** کمی متفاوت باشد.

### نحوه استخراج دقیق آدرس و HTML تمیز از مرورگر (بدون افشای کوکی و رمز)
1. با مرورگر کروم یا فایرفاکس وارد `pooya.um.ac.ir` شوید.
2. کلید `F12` را بزنید و وارد تب **Network** شوید (تیک `Preserve log` را روشن کنید).
3. در منوی پویا وارد صفحات زیر شوید:
   - صفحه **برنامه غذایی / رزرو سلف** (مربوط به منو و رزروها)
   - صفحه **حضور و غیاب دانشجو**
4. در تب Network روی درخواست `GET` مربوط به صفحه (نوع `Document` یا `XHR/Fetch`) کلیک راست کنید و **Copy → Copy URL** را بزنید.
5. برای بررسی ساختار جدول توسط خودتان (یا تست با پارسرهای `src/portal/pooya/food.ts` و `src/portal/pooya/attendance.ts`):
   - روی همان پاسخ در تب **Response** یا در کنسول با `document.documentElement.outerHTML` خروجی HTML جدول را کپی کنید.
   - **هشدار:** هنگام ذخیره یا اشتراک‌گذاری فایل HTML، هرگز هدرهای `Cookie`، `Set-Cookie` یا مشخصات محرمانه ورود را کپی نکنید.

### اعمال آدرس‌های کالیبره‌شده (۲ روش سریع)
- **روش الف (بدون نیاز به دیپلوی مجدد — ذخیره مستقیم در `BotSettings` روی D1):**
  کلیدهای `pooyaFoodMenuUrl`، `pooyaFoodReserveUrl` و `pooyaAttendanceUrl` را با یک دستور Wrangler در دیتابیس D1 ثبت کنید:
  ```powershell
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  npx wrangler d1 execute fum-portal-bot-db --remote --command "INSERT INTO settings (key, value, updated_at) VALUES ('pooyaFoodMenuUrl', json_quote('https://pooya.um.ac.ir/PATH_TO_FOOD_MENU.php'), $now), ('pooyaFoodReserveUrl', json_quote('https://pooya.um.ac.ir/PATH_TO_RESERVES.php'), $now), ('pooyaAttendanceUrl', json_quote('https://pooya.um.ac.ir/PATH_TO_ATTENDANCE.php'), $now) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at;"
  ```
- **روش ب (تغییر در کد منبع و دیپلوی مجدد):**
  مقادیر پیش‌فرض زیر را ویرایش کرده و دوباره `npm run deploy` را اجرا کنید:
  - [`src/portal/pooya/food.ts`](../src/portal/pooya/food.ts): ثابت‌های `DEFAULT_POOYA_FOOD_MENU_URL` و `DEFAULT_POOYA_FOOD_RESERVE_URL`
  - [`src/portal/pooya/attendance.ts`](../src/portal/pooya/attendance.ts): ثابت `DEFAULT_POOYA_ATTENDANCE_URL`

---

## گام ۵: راه‌اندازی حالت پشتیبان `PULL_RELAY` (آی‌پی ایران)

اگر آی‌پی کلادفلر در گام ۰ مسدود شد یا بعداً در پنل `/admin` پیام خطای کپچا دیدید:

1. در تلگرام دستور `/admin` را بزنید → وارد **تنظیم اتصال** شوید → دکمه **PULL_RELAY** را بزنید. (اگر قبلاً مدارشکن `OPEN` شده بود، دکمه **🔓 ریست مدارشکن** را هم بزنید.)
2. مطابق راهنمای کامل [`relay/README.md`](../relay/README.md)، فایل `relay/.env` را بسازید و دستور `npm run relay` را روی PC ویندوز (یا Termux اندروید) اجرا کنید.
3. در این حالت:
   - کرون ۵ دقیقه‌ای کلادفلر فقط یادآورهای محلی (صبحانه، پیش از ناهار، سه‌شنبه/چهارشنبه غذا، برنامه هفتگی پنجشنبه شب، ددلاین‌های VU و هشدار آفلاین شدن رله پس از ۶ ساعت) را بدون هیچ درخواست HTTP به دانشگاه ارسال می‌کند.
   - ایجنت رله هر ۱ دقیقه کارهای سررسیدشده را از Worker می‌گیرد، با آی‌پی ایران پورتال‌ها را می‌خواند و فقط خروجی پارس‌شده را با امضای HMAC-SHA256 به Worker تحویل می‌دهد.

---

## گام ۶: چک‌لیست تست نهایی روی تلگرام و کلادفلر

پس از دیپلوی، موارد زیر را به ترتیب تست کنید:

1. **شروع کار و منو:** در تلگرام `/start` بفرستید؛ منوی اصلی فارسی با دکمه‌های شیشه‌ای باید نمایش داده شود.
2. **ورود به پنل مدیریت:** `/admin` بفرستید و از «تنظیم اتصال» روش ارتباط، مدارشکن و وضعیت نشست‌ها را بررسی کنید.
3. **همگام‌سازی دستی اولیه (Baseline Sync):**
   - در `/admin` وارد **همگام‌سازی** شوید و یک بار **📚 سامانه VU**، **📅 برنامه کلاسی**، **🍽️ تغذیه (سلف یاس)**، **🎓 نمرات پویا** و **📋 حضور و غیاب** را اجرا کنید (در حالت `PULL_RELAY` در صف رله قرار می‌گیرند و با اولین چرخه `npm run relay` اجرا می‌شوند).
   - بررسی کنید که سینک اولیه هیچ اسپم/اعلان قدیمی ارسال نکند و دستورات `/today`، `/schedule`، `/food`، `/grades`، `/attendance` و `/deadlines` اطلاعات واقعی شما را برگردانند.
4. **بررسی لاگ‌ها و Traceها در Cloudflare:**
   - در داشبورد Cloudflare به بخش **Workers & Pages → fum-portal-bot → Observability (Logs / Traces)** بروید و مطمئن شوید لاگ‌های JSON ساختاریافته ثبت می‌شوند و هیچ رمز عبور، کوکی یا توکنی در لاگ‌ها دیده نمی‌شود.
   - همچنین با ارسال دستور `/admin` → **گزارش فعالیت** یا **تنظیم اتصال ← جزئیات سیستم** می‌توانید تعداد رکوردهای D1 و وضعیت رله را مستقیم در تلگرام ببینید.
5. **تست امنیت (رد شدن کاربران غریبه):**
   - با یک اکانت تلگرام دیگر (یا ارسال پیام آزمایشی به وبهوک با `chat.id` متفاوت) یک پیام `/start` یا `/admin` به ربات بفرستید؛ ربات نباید **هیچ** پاسخی به کاربر غریبه بدهد و نباید هیچ تغییری در D1 ثبت شود.
