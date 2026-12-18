import { principalFromToken, requireRole, type Principal } from "./auth.js";
import { hashInput, newTraceId, type AuditSink } from "./audit.js";
import { ToolError } from "./errors.js";
import type { RateLimiter } from "./rateLimit.js";
import type { QuickBiteClient } from "./client.js";
import type { ToolDef, ToolContext } from "./tools.js";

export interface Deps {
  client: QuickBiteClient; token?: string; jwtSecret?: string;
  readLimiter: RateLimiter; writeLimiter: RateLimiter; audit: AuditSink;
  idempotency: ToolContext["idempotency"]; now?: () => number;
}
export type ToolResult = { ok: true; trace_id: string; data: unknown } | { ok: false; trace_id: string; error: ReturnType<ToolError["toJSON"]> };

/** Single choke point every tool call goes through: authn -> authz -> rate limit -> validation -> handler -> output check -> audit. */
export async function executeTool(tool: ToolDef, deps: Deps, rawInput: unknown): Promise<ToolResult> {
  const trace_id = newTraceId();
  const t0 = (deps.now ?? Date.now)();
  let principal: Principal | undefined;
  const log = (outcome: "ok" | "error", error_code?: string) =>
    deps.audit({
      ts: new Date().toISOString(), trace_id, principal: principal?.id ?? "anonymous", role: principal?.role ?? "none",
      tool: tool.name, input_hash: hashInput(rawInput), outcome, error_code, latency_ms: (deps.now ?? Date.now)() - t0,
    });
  try {
    if (tool.role === "any") {
      try { principal = principalFromToken(deps.token, deps.jwtSecret); } catch { /* public tool: anonymous allowed */ }
    } else {
      principal = principalFromToken(deps.token, deps.jwtSecret);
      requireRole(principal, tool.role);
    }
    (tool.write ? deps.writeLimiter : deps.readLimiter).consume(principal?.id ?? "anonymous");

    const parsed = tool.input.safeParse(rawInput ?? {});
    if (!parsed.success)
      throw new ToolError("VALIDATION_ERROR", parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));

    const ctx = { principal: principal ?? { id: "anonymous", role: "customer", token: "" }, client: deps.client, idempotency: deps.idempotency } as ToolContext;
    const out = await tool.handler(ctx, parsed.data);
    const checked = tool.output.safeParse(out);
    if (!checked.success) throw new ToolError("UPSTREAM_ERROR", "Upstream response did not match the tool's output schema.");
    log("ok");
    return { ok: true, trace_id, data: checked.data };
  } catch (e) {
    const err = e instanceof ToolError ? e : new ToolError("UPSTREAM_ERROR", "Unexpected internal error.", false);
    log("error", err.code);
    return { ok: false, trace_id, error: err.toJSON() };
  }
}
