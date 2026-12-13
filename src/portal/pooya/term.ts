import { startOfIranianWeekIso } from "../../lib/jalali";
import { normalizeFa, toEnglishDigits } from "../../lib/text";
import type { Parity, PooyaTermInfo } from "../../types/domain";
import { PortalError } from "../errors";
import { extractVisibleText, looksLikeMaintenanceOrErrorPage } from "../html-sax";

export const POOYA_MAIN_FRAME_URL = "https://pooya.um.ac.ir/gateway/PuyaMainFrame2.php";

/**
 * Parses Pooya `PuyaMainFrame2.php` academic year, semester, and week parity (زوج/فرد).
 * Throws `PortalError("PARSE_MISMATCH")` on maintenance pages or missing term markers.
 */
export function parsePooyaTermInfo(html: string, nowMs: number = Date.now()): PooyaTermInfo {
  if (looksLikeMaintenanceOrErrorPage(html)) {
    throw new PortalError("PARSE_MISMATCH", "Pooya main frame missing academic year and week parity");
  }

  const normalized = normalizeFa(toEnglishDigits(extractVisibleText(html)));

  const eduYearMatch =
    normalized.match(/سال\s*تحصیلی\s*[:：]?\s*(\d{4}\s*-\s*\d{4})/) ??
    normalized.match(/\b(1[34]\d{2}\s*-\s*1[34]\d{2})\b/);
  const eduYear = eduYearMatch?.[1] ? eduYearMatch[1].replace(/\s+/g, "") : null;

  const semesterMatch =
    normalized.match(/نیمسال\s*(اول|دوم|سوم|تابستان)/) ??
    normalized.match(/ترم\s*(اول|دوم|سوم|تابستان)/);
  const semester = semesterMatch?.[1] ?? null;

  const parityMatch = normalized.match(/هفته\s*[:：]?\s*(زوج|فرد)/);
  let currentParity: Parity | null = null;
  if (parityMatch?.[1] === "زوج") {
    currentParity = "even";
  } else if (parityMatch?.[1] === "فرد") {
    currentParity = "odd";
  }

  if (eduYear === null && currentParity === null) {
    throw new PortalError("PARSE_MISMATCH", "Pooya main frame missing academic year and week parity");
  }

  const parityWeekStartIso =
    currentParity !== null ? startOfIranianWeekIso(new Date(nowMs)) : null;

  return {
    currentParity,
    parityWeekStartIso,
    eduYear,
    semester,
    updatedAt: nowMs,
  };
}
