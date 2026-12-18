import { describe, it, expect, vi } from "vitest";
import { createHmac } from "node:crypto";
import { QuickBiteClient } from "../src/client.js";
import { RateLimiter } from "../src/rateLimit.js";
import { executeTool, type Deps } from "../src/execute.js";
import * as T from "../src/tools.js";
import type { AuditEntry } from "../src/audit.js";

const SECRET = "test-secret";
const jwt = (payload: object) => {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${h}.${p}.${createHmac("sha256", SECRET).update(`${h}.${p}`).digest("base64url")}`;
};
const CUSTOMER = jwt({ id: "user1" });
const ADMIN = jwt({ email: "a@x.com", role: "admin" });

const MENU = [
  { _id: "f1", name: "Greek Salad", description: "fresh", price: 180, category: "Salad" },
  { _id: "f2", name: "Veg Pasta", description: "creamy", price: 90, category: "Pasta" },
];
const ORDERS = [{ _id: "o1", userId: "user1", items: [{ name: "Greek Salad", quantity: 1 }], amount: 225, status: "Food Processing", payment: false, date: "2026-01-01" }];

const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
function fakeBackend(over: Partial<Record<string, () => Response>> = {}) {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (url: any, init: any) => {
    const path = new URL(url).pathname; calls.push(path);
    if (over[path]) return over[path]!();
    if (path === "/api/food/list") return json({ success: true, data: MENU });
    if (path === "/api/order/userorders") return json({ success: true, data: ORDERS });
    if (path === "/api/order/place") return json({ success: true, session_url: "https://stripe.test/pay" });
    if (path === "/api/order/list") return json({ success: true, data: ORDERS });
    if (path === "/api/order/status") return json({ success: true, message: "ok" });
    return json({ success: false, message: "Not Authorized Login Again" });
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

function setup(token: string | undefined, opts: { over?: any; writeRpm?: number; timeoutMs?: number } = {}) {
  const be = fakeBackend(opts.over);
  const audit: AuditEntry[] = [];
  const deps: Deps = {
    client: new QuickBiteClient("http://api", { timeoutMs: opts.timeoutMs ?? 1000, fetchImpl: be.fetchImpl, sleep: async () => {} }),
    token, jwtSecret: SECRET,
    readLimiter: new RateLimiter(100), writeLimiter: new RateLimiter(opts.writeRpm ?? 100),
    audit: (e) => audit.push(e), idempotency: new Map(),
  };
  return { deps, audit, ...be };
}
const ADDR = { firstName: "A", lastName: "Y", email: "a@y.com", street: "1 Main", city: "Delhi", state: "DL", zipcode: "110001", country: "India", phone: "9999999999" };
const order = (key = "key-12345678", items = [{ item_id: "f2", quantity: 2 }]) => ({ idempotency_key: key, items, address: ADDR });

describe("search_menu", () => {
  it("filters by price and works without a token", async () => {
    const { deps } = setup(undefined);
    const r: any = await executeTool(T.searchMenu, deps, { max_price_inr: 100 });
    expect(r.ok).toBe(true);
    expect(r.data.items.map((i: any) => i.id)).toEqual(["f2"]);
  });
});

describe("authorization", () => {
  it("blocks a customer from admin tools without touching the backend", async () => {
    const { deps, calls } = setup(CUSTOMER);
    const r: any = await executeTool(T.adminUpdateOrderStatus, deps, { order_id: "o1", status: "Delivered" });
    expect(r.error.code).toBe("FORBIDDEN");
    expect(calls).toHaveLength(0);
  });
  it("rejects missing, forged and expired tokens", async () => {
    expect(((await executeTool(T.listMyOrders, setup(undefined).deps, {})) as any).error.code).toBe("UNAUTHENTICATED");
    const forged = CUSTOMER.slice(0, -3) + "abc";
    expect(((await executeTool(T.listMyOrders, setup(forged).deps, {})) as any).error.code).toBe("UNAUTHENTICATED");
    const expired = jwt({ id: "user1", exp: 1 });
    expect(((await executeTool(T.listMyOrders, setup(expired).deps, {})) as any).error.code).toBe("UNAUTHENTICATED");
  });
  it("lets admin list and update orders", async () => {
    const { deps } = setup(ADMIN);
    expect(((await executeTool(T.adminListOrders, deps, {})) as any).ok).toBe(true);
    expect(((await executeTool(T.adminUpdateOrderStatus, deps, { order_id: "o1", status: "Delivered" })) as any).ok).toBe(true);
  });
});

describe("orders", () => {
  it("returns NOT_FOUND for an order that is not the caller's", async () => {
    const r: any = await executeTool(T.getOrderStatus, setup(CUSTOMER).deps, { order_id: "someone-elses" });
    expect(r.error.code).toBe("NOT_FOUND");
  });
  it("prices server-side, adds delivery fee, and returns a payment link", async () => {
    const r: any = await executeTool(T.placeOrder, setup(CUSTOMER).deps, order());
    expect(r.data).toMatchObject({ order_subtotal_inr: 180, delivery_fee_inr: 45, total_inr: 225, payment_url: "https://stripe.test/pay", replayed: false });
  });
  it("is idempotent: same key replays without creating a second order", async () => {
    const { deps, calls } = setup(CUSTOMER);
    await executeTool(T.placeOrder, deps, order());
    const again: any = await executeTool(T.placeOrder, deps, order());
    expect(again.data.replayed).toBe(true);
    expect(calls.filter((c) => c === "/api/order/place")).toHaveLength(1);
  });
  it("rejects reuse of a key with different input", async () => {
    const { deps } = setup(CUSTOMER);
    await executeTool(T.placeOrder, deps, order());
    const r: any = await executeTool(T.placeOrder, deps, order("key-12345678", [{ item_id: "f1", quantity: 1 }]));
    expect(r.error.code).toBe("CONFLICT");
  });
  it("fails on unknown items before any write", async () => {
    const { deps, calls } = setup(CUSTOMER);
    const r: any = await executeTool(T.placeOrder, deps, order("key-87654321", [{ item_id: "nope", quantity: 1 }]));
    expect(r.error.code).toBe("NOT_FOUND");
    expect(calls).not.toContain("/api/order/place");
  });
});

describe("validation, limits, reliability", () => {
  it("returns a structured validation error", async () => {
    const r: any = await executeTool(T.placeOrder, setup(CUSTOMER).deps, order("short", [{ item_id: "f1", quantity: 0 }]));
    expect(r.error.code).toBe("VALIDATION_ERROR");
    expect(r.error.retryable).toBe(false);
  });
  it("rate-limits writes and tells the agent when to retry", async () => {
    const { deps } = setup(CUSTOMER, { writeRpm: 2 });
    for (let i = 0; i < 2; i++) await executeTool(T.addToCart, deps, { item_id: "f1" });
    const r: any = await executeTool(T.addToCart, deps, { item_id: "f1" });
    expect(r.error).toMatchObject({ code: "RATE_LIMITED", retryable: true });
    expect(r.error.retry_after_ms).toBeGreaterThan(0);
  });
  it("retries idempotent reads on 5xx but never retries writes", async () => {
    let n = 0;
    const flaky = setup(CUSTOMER, { over: { "/api/food/list": () => (n++ < 2 ? json({}, 503) : json({ success: true, data: MENU })) } });
    expect(((await executeTool(T.searchMenu, flaky.deps, {})) as any).ok).toBe(true);
    expect(n).toBe(3);
    const down = setup(CUSTOMER, { over: { "/api/order/place": () => json({}, 500) } });
    const r: any = await executeTool(T.placeOrder, down.deps, order());
    expect(r.error.code).toBe("UPSTREAM_ERROR");
    expect(down.calls.filter((c) => c === "/api/order/place")).toHaveLength(1);
  });
  it("times out slow upstreams with a retryable error", async () => {
    const { deps } = setup(CUSTOMER, { timeoutMs: 20 });
    (deps.client as any).f = (_u: any, init: any) => new Promise((_r, rej) => init.signal.addEventListener("abort", () => rej(Object.assign(new Error("x"), { name: "AbortError" }))));
    const r: any = await executeTool(T.getCart, deps, {});
    expect(r.error).toMatchObject({ code: "UPSTREAM_TIMEOUT", retryable: true });
  });
});

describe("audit log", () => {
  it("records who/what/outcome with a hashed input and never the raw payload", async () => {
    const { deps, audit } = setup(CUSTOMER);
    await executeTool(T.placeOrder, deps, order());
    await executeTool(T.adminListOrders, deps, {});
    expect(audit[0]).toMatchObject({ principal: "user1", role: "customer", tool: "place_order", outcome: "ok" });
    expect(audit[1]).toMatchObject({ tool: "admin_list_orders", outcome: "error", error_code: "FORBIDDEN" });
    expect(JSON.stringify(audit)).not.toContain("9999999999");
    expect(audit[0].trace_id).toBeTruthy();
  });
});
