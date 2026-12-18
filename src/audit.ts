import { createHash, randomUUID } from "node:crypto";

export interface AuditEntry {
  ts: string; trace_id: string; principal: string; role: string; tool: string;
  input_hash: string; outcome: "ok" | "error"; error_code?: string; latency_ms: number;
}

export const newTraceId = () => randomUUID();
export const hashInput = (v: unknown) =>
  createHash("sha256").update(JSON.stringify(v ?? null)).digest("hex").slice(0, 16);

/** Structured JSON audit line. Goes to stderr: stdout is reserved for the MCP protocol. */
export type AuditSink = (e: AuditEntry) => void;
export const stderrSink: AuditSink = (e) => process.stderr.write(JSON.stringify(e) + "\n");
