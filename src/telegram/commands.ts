import type { BotRepository } from "../db/repository";
import type { SnapshotRepository } from "../db/snapshots";
import { flipParity, getTehranParts } from "../lib/jalali";
import { filterScheduleForDay } from "../portal/pooya/schedule";
import { getNextWeekJalaliRange, resolveCurrentParity } from "../scheduler/reminders";
import type { InlineKeyboardMarkup, TelegramClient } from "./api";
import {
  formatAttendance,
  formatDeadlines,
  formatFoodStatus,
  formatGrades,
  formatTodayBrief,
  formatWeeklySchedule,
  formatWelcomeMenu,
} from "./formatters";

const HOUR_MS = 3_600_000;
const CANCELLED_FOOD_RE =
  /لغو|حذف|باطل|ابطال|کنسل|نشده|ندارد|خالی|عدم|cancel|deleted|rejected|unreserved|none/i;

const BACK_TO_MENU_MARKUP: InlineKeyboardMarkup = {
  inline_keyboard: [[{ text: "🏠 منوی اصلی", callback_data: "cmd:menu" }]],
};

function normalizeCommandToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("/")) {
    const firstWord = trimmed.split(/\s+/)[0] ?? "";
    const withoutBot = firstWord.split("@")[0] ?? firstWord;
    return withoutBot.toLowerCase();
  }
  return trimmed;
}

async function deliverReply(
  tg: TelegramClient,
  chatId: string | number,
  text: string,
  replyMarkup: InlineKeyboardMarkup | undefined,
  editMessageId?: number,
): Promise<void> {
  const opts = {
    parseMode: "HTML" as const,
    replyMarkup,
    disableWebPagePreview: true,
  };
  if (editMessageId !== undefined) {
    await tg.editMessageText(chatId, editMessageId, text, opts);
    return;
  }
  await tg.sendMessage(chatId, text, opts);
}

/**
 * Handles student-facing slash commands and `cmd:*` inline callbacks.
 * Returns `true` if recognized and handled, `false` otherwise.
 */
export async function handleStudentCommand(
  command: string,
  chatId: string | number,
  repo: BotRepository,
  snapshots: SnapshotRepository,
  tg: TelegramClient,
  nowMs: number = Date.now(),
  editMessageId?: number,
): Promise<boolean> {
  const token = normalizeCommandToken(command);

  switch (token) {
    case "/start":
    case "/menu":
    case "cmd:menu": {
      const { text, replyMarkup } = formatWelcomeMenu();
      await deliverReply(tg, chatId, text, replyMarkup, editMessageId);
      return true;
    }

    case "/today":
    case "cmd:today": {
      const tehran = getTehranParts(new Date(nowMs));
      const [settings, termState, allSlots, todayRes, upcoming] = await Promise.all([
        repo.getSettings(),
        snapshots.getPooyaTermState(),
        snapshots.listPooyaSchedule(),
        snapshots.getFoodReservationByDate(tehran.jalaliDateStr),
        snapshots.listUpcomingVuDeadlines(nowMs),
      ]);

      const parity = resolveCurrentParity(settings, termState, nowMs);
      const todaySlots =
        parity !== null
          ? filterScheduleForDay(allSlots, tehran.dayOfWeek, parity)
          : allSlots.filter(
              (slot) => slot.dayOfWeek === tehran.dayOfWeek && slot.weekType === "all",
            );
      const todayLunch =
        !settings.foodExpiredOn && todayRes && !CANCELLED_FOOD_RE.test(todayRes.status) ? todayRes : null;
      const urgentDeadlines = upcoming.filter(
        (item) =>
          item.dueAt !== null &&
          item.dueAt > nowMs &&
          item.dueAt <= nowMs + 24 * HOUR_MS &&
          item.submissionStatus !== "submitted",
      );

      const text = formatTodayBrief({
        nowMs,
        parity,
        todaySlots,
        todayLunch,
        urgentDeadlines,
      });
      await deliverReply(tg, chatId, text, BACK_TO_MENU_MARKUP, editMessageId);
      return true;
    }

    case "/schedule":
    case "cmd:schedule:current":
    case "cmd:schedule:next": {
      const mode = token === "cmd:schedule:next" ? "next" : "current";
      const [settings, termState, slots] = await Promise.all([
        repo.getSettings(),
        snapshots.getPooyaTermState(),
        snapshots.listPooyaSchedule(),
      ]);
      const currentParity = resolveCurrentParity(settings, termState, nowMs);
      const displayParity =
        mode === "next" && currentParity !== null
          ? flipParity(currentParity)
          : currentParity;

      const { text, replyMarkup } = formatWeeklySchedule({
        slots,
        parity: displayParity,
        mode,
      });
      await deliverReply(tg, chatId, text, replyMarkup, editMessageId);
      return true;
    }

    case "/food":
    case "cmd:food": {
      const { foodExpiredOn } = await repo.getSettings();
      if (foodExpiredOn) {
        await deliverReply(tg, chatId,
          `⚠️ طبق پیام پویا، اعتبار تغذیه شما در ${foodExpiredOn} پایان یافته است. پس از تمدید اعتبار در دانشگاه، تغذیه را دوباره همگام کنید.`,
          BACK_TO_MENU_MARKUP, editMessageId);
        return true;
      }
      const nextWeek = getNextWeekJalaliRange(nowMs);
      const [menu, reservations] = await Promise.all([
        snapshots.listFoodMenu(),
        snapshots.listFoodReservations(),
      ]);
      const text = formatFoodStatus({
        menu,
        reservations,
        nextWeekStartJalali: nextWeek.startJalali,
        nextWeekEndJalali: nextWeek.endJalali,
      });
      await deliverReply(tg, chatId, text, BACK_TO_MENU_MARKUP, editMessageId);
      return true;
    }

    case "/grades":
    case "cmd:grades": {
      const items = await snapshots.listPooyaGrades();
      const text = formatGrades(items);
      await deliverReply(tg, chatId, text, BACK_TO_MENU_MARKUP, editMessageId);
      return true;
    }

    case "/attendance":
    case "cmd:attendance": {
      const [settings, records] = await Promise.all([
        repo.getSettings(),
        snapshots.listPooyaAttendance(),
      ]);
      const text = formatAttendance(records, settings.absenceWarningThreshold);
      await deliverReply(tg, chatId, text, BACK_TO_MENU_MARKUP, editMessageId);
      return true;
    }

    case "/deadlines":
    case "cmd:deadlines": {
      const items = await snapshots.listUpcomingVuDeadlines(nowMs);
      const { text, replyMarkup } = formatDeadlines(items, nowMs);
      await deliverReply(tg, chatId, text, replyMarkup ?? BACK_TO_MENU_MARKUP, editMessageId);
      return true;
    }

    default:
      return false;
  }
}
