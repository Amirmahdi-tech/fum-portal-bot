import type { BotRepository } from "../db/repository";
import type { BotSettings } from "../types/domain";
import { PortalError, type PortalErrorCode, isPortalError } from "./errors";

export { PortalError, isPortalError };
export type { PortalErrorCode };

// Upstream error text can contain login forms, cookies and identifying URLs.
const safeReasons: Record<PortalErrorCode | "UNKNOWN", string> = {
  CAPTCHA: "دانشگاه کپچا خواسته است.",
  AUTH_FAILED: "ورود به دانشگاه تأیید نشد.",
  HTTP_BLOCKED: "دانشگاه اتصال را نپذیرفت.",
  FORBIDDEN_WRITE: "درخواست خارج از دسترسی مجاز بود.",
  PARSE_MISMATCH: "ساختار پاسخ دانشگاه قابل خواندن نبود.",
  TIMEOUT: "زمان انتظار برای پاسخ تمام شد.",
  NETWORK: "ارتباط با دانشگاه برقرار نشد.",
  NO_CREDENTIALS: "اطلاعات ورود ثبت نشده است.",
  RESPONSE_TOO_LARGE: "پاسخ دانشگاه بیش از حد بزرگ بود.",
  RELAY_OFFLINE: "دستگاه رله آفلاین است.",
  UNKNOWN: "بررسی دانشگاه ناموفق بود.",
};

export interface CircuitFailureOutcome {
  opened: boolean;
  shouldNotify: boolean;
  code: PortalErrorCode | "UNKNOWN";
  reason: string;
}

/**
 * Zero-retry anti-ban circuit breaker backed by D1 `settings` and `runtime_logs`.
 */
export class CircuitBreaker {
  constructor(private readonly repo: BotRepository) {}

  canRunPortalChecks(settings: BotSettings): boolean {
    return settings.botState === "ACTIVE" && settings.circuitState === "CLOSED";
  }

  async recordSuccess(_module: string, nowMs: number = Date.now()): Promise<void> {
    const settings = await this.repo.getSettings();
    if (settings.consecutiveParseMismatches !== 0 || settings.consecutiveAuthFailures !== 0) {
      await this.repo.updateSettings(
        {
          consecutiveParseMismatches: 0,
          consecutiveAuthFailures: 0,
        },
        nowMs,
      );
    }
  }

  async recordFailure(
    module: string,
    error: unknown,
    nowMs: number = Date.now(),
  ): Promise<CircuitFailureOutcome> {
    const code: PortalErrorCode | "UNKNOWN" = isPortalError(error) ? error.code : "UNKNOWN";
    const reason = safeReasons[code];

    if (code === "RELAY_OFFLINE") {
      return {
        opened: false,
        shouldNotify: false,
        code,
        reason,
      };
    }

    const settings = await this.repo.getSettings();

    if (
      code === "CAPTCHA" ||
      code === "AUTH_FAILED" ||
      code === "HTTP_BLOCKED" ||
      code === "FORBIDDEN_WRITE"
    ) {
      const nextAuthFailures = settings.consecutiveAuthFailures + 1;
      await this.repo.updateSettings(
        {
          circuitState: "OPEN",
          circuitOpenedAt: nowMs,
          circuitReason: `${code}: ${reason}`,
          consecutiveAuthFailures: nextAuthFailures,
        },
        nowMs,
      );
      await this.repo.appendLog(
        "error",
        module,
        `Circuit opened (${code})`,
        { code, reason },
        nowMs,
      );
      return {
        opened: true,
        shouldNotify: true,
        code,
        reason,
      };
    }

    if (code === "PARSE_MISMATCH") {
      const nextParseMismatches = settings.consecutiveParseMismatches + 1;
      if (nextParseMismatches < 2) {
        await this.repo.updateSettings(
          { consecutiveParseMismatches: nextParseMismatches },
          nowMs,
        );
        await this.repo.appendLog(
          "warn",
          module,
          `Parse mismatch (${nextParseMismatches}/2)`,
          { code, reason },
          nowMs,
        );
        return {
          opened: false,
          shouldNotify: false,
          code,
          reason,
        };
      }

      await this.repo.updateSettings(
        {
          circuitState: "OPEN",
          circuitOpenedAt: nowMs,
          circuitReason: `PARSE_MISMATCH: ${reason}`,
          consecutiveParseMismatches: nextParseMismatches,
        },
        nowMs,
      );
      await this.repo.appendLog(
        "error",
        module,
        `Circuit opened after ${nextParseMismatches} consecutive parse mismatches`,
        { code, reason },
        nowMs,
      );
      return {
        opened: true,
        shouldNotify: true,
        code,
        reason,
      };
    }

    // Transient NETWORK / TIMEOUT or non-anti-ban errors keep circuit CLOSED
    await this.repo.appendLog(
      "warn",
      module,
      `Portal check warning (${code})`,
      { code, reason },
      nowMs,
    );
    return {
      opened: false,
      shouldNotify: false,
      code,
      reason,
    };
  }

  async reset(nowMs: number = Date.now()): Promise<BotSettings> {
    const updated = await this.repo.updateSettings(
      {
        circuitState: "CLOSED",
        circuitOpenedAt: null,
        circuitReason: null,
        consecutiveAuthFailures: 0,
        consecutiveParseMismatches: 0,
      },
      nowMs,
    );
    await this.repo.appendLog(
      "info",
      "circuit-breaker",
      "Circuit breaker reset to CLOSED",
      undefined,
      nowMs,
    );
    return updated;
  }
}
