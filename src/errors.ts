export type ErrorCode =
  | "VALIDATION_ERROR" | "UNAUTHENTICATED" | "FORBIDDEN" | "NOT_FOUND"
  | "RATE_LIMITED" | "UPSTREAM_ERROR" | "UPSTREAM_TIMEOUT" | "CONFLICT";

/** Structured, agent-friendly error: tells the agent what happened and whether retrying can help. */
export class ToolError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public retryable = false,
    public retryAfterMs?: number,
  ) {
    super(message);
  }
  toJSON() {
    return { code: this.code, message: this.message, retryable: this.retryable, retry_after_ms: this.retryAfterMs };
  }
}
