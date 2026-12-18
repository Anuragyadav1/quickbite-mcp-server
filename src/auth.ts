import { createHmac, timingSafeEqual } from "node:crypto";
import { ToolError } from "./errors.js";

export type Role = "customer" | "admin";
export interface Principal { id: string; role: Role; token: string }

const b64 = (s: string) => Buffer.from(s, "base64url");

/**
 * Derive the principal from the backend-issued JWT.
 * The backend re-verifies the token on every call, so decoding is enough for role gating;
 * if a secret is supplied we also verify the HS256 signature locally (fail fast).
 */
export function principalFromToken(token: string | undefined, secret?: string): Principal {
  if (!token) throw new ToolError("UNAUTHENTICATED", "No QUICKBITE_TOKEN configured for this agent session.");
  const parts = token.split(".");
  if (parts.length !== 3) throw new ToolError("UNAUTHENTICATED", "Malformed token.");
  if (secret) {
    const expected = createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest();
    const actual = b64(parts[2]);
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
      throw new ToolError("UNAUTHENTICATED", "Token signature invalid.");
  }
  let payload: { id?: string; email?: string; role?: string; exp?: number };
  try { payload = JSON.parse(b64(parts[1]).toString("utf8")); }
  catch { throw new ToolError("UNAUTHENTICATED", "Malformed token payload."); }
  if (payload.exp && payload.exp * 1000 < Date.now()) throw new ToolError("UNAUTHENTICATED", "Token expired.");
  if (payload.role === "admin") return { id: payload.email ?? "admin", role: "admin", token };
  if (payload.id) return { id: payload.id, role: "customer", token };
  throw new ToolError("UNAUTHENTICATED", "Token has no usable identity.");
}

export function requireRole(p: Principal, needed: Role | "any") {
  if (needed !== "any" && p.role !== needed)
    throw new ToolError("FORBIDDEN", `This tool requires the '${needed}' role; current principal is '${p.role}'.`);
}
