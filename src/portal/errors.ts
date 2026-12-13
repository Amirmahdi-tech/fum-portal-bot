export { sanitizeErrorMessage } from "../lib/text";

export type PortalErrorCode =
  | "FORBIDDEN_WRITE"
  | "CAPTCHA"
  | "AUTH_FAILED"
  | "HTTP_BLOCKED"
  | "PARSE_MISMATCH"
  | "NETWORK"
  | "TIMEOUT"
  | "RESPONSE_TOO_LARGE"
  | "RELAY_OFFLINE"
  | "NO_CREDENTIALS";

export interface PortalErrorOptions {
  statusCode?: number;
  url?: string;
  cause?: unknown;
}

export class PortalError extends Error {
  readonly code: PortalErrorCode;
  readonly statusCode?: number;
  readonly url?: string;

  constructor(code: PortalErrorCode, message: string, opts?: PortalErrorOptions) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "PortalError";
    this.code = code;
    this.statusCode = opts?.statusCode;
    this.url = opts?.url;
  }
}

export function isPortalError(err: unknown): err is PortalError {
  return err instanceof PortalError;
}
