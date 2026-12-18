import { ToolError } from "./errors.js";

export interface HttpOpts { timeoutMs: number; fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> }

/**
 * Thin client over the QuickBite REST API.
 * - The backend answers HTTP 200 with {success:false,message} on failures, so we map that to ToolError.
 * - Timeouts on every call. Retries (with backoff) ONLY for idempotent reads: retrying a write could double-order.
 */
export class QuickBiteClient {
  private f: typeof fetch; private sleep: (ms: number) => Promise<void>;
  constructor(private baseUrl: string, private opts: HttpOpts) {
    this.f = opts.fetchImpl ?? fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  async request<T = any>(method: "GET" | "POST", path: string, o: { token?: string; body?: unknown; retry?: boolean } = {}): Promise<T> {
    const attempts = o.retry ? 3 : 1;
    let last: ToolError | undefined;
    for (let i = 0; i < attempts; i++) {
      try { return await this.once<T>(method, path, o.token, o.body); }
      catch (e) {
        if (!(e instanceof ToolError) || !e.retryable) throw e;
        last = e;
        if (i < attempts - 1) await this.sleep(200 * 2 ** i);
      }
    }
    throw last!;
  }

  private async once<T>(method: string, path: string, token?: string, body?: unknown): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.opts.timeoutMs);
    let res: Response;
    try {
      res = await this.f(this.baseUrl + path, {
        method,
        headers: { "Content-Type": "application/json", ...(token ? { token } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctrl.signal,
      });
    } catch (e: any) {
      if (e?.name === "AbortError") throw new ToolError("UPSTREAM_TIMEOUT", "QuickBite API timed out.", true);
      throw new ToolError("UPSTREAM_ERROR", "QuickBite API unreachable.", true);
    } finally { clearTimeout(timer); }

    if (res.status >= 500) throw new ToolError("UPSTREAM_ERROR", `QuickBite API error (${res.status}).`, true);
    let json: any;
    try { json = await res.json(); } catch { throw new ToolError("UPSTREAM_ERROR", "Invalid response from API.", false); }
    if (json?.success === false) {
      const msg: string = json.message ?? "Request failed";
      if (/not authorized|invalid or expired token/i.test(msg)) throw new ToolError("UNAUTHENTICATED", msg);
      if (/not found|does not exist/i.test(msg)) throw new ToolError("NOT_FOUND", msg);
      throw new ToolError("UPSTREAM_ERROR", msg);
    }
    return json as T;
  }
}
