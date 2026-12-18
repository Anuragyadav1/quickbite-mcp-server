import { z } from "zod";
import { ToolError } from "./errors.js";
import type { Principal, Role } from "./auth.js";
import type { QuickBiteClient } from "./client.js";

export interface ToolContext {
  principal: Principal;
  client: QuickBiteClient;
  idempotency: Map<string, { hash: string; result: unknown }>;
}

export interface ToolDef<I extends z.ZodTypeAny = z.ZodTypeAny, O extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  description: string;
  role: Role | "any";
  write: boolean;
  input: I;
  output: O;
  handler: (ctx: ToolContext, input: z.infer<I>) => Promise<z.infer<O>>;
}
const tool = <I extends z.ZodTypeAny, O extends z.ZodTypeAny>(t: ToolDef<I, O>) => t;

// ---- shared schemas -------------------------------------------------------
export const ORDER_STATUSES = ["Food Processing", "Out for Delivery", "Delivered"] as const;
const MenuItem = z.object({ id: z.string(), name: z.string(), description: z.string(), price_inr: z.number(), category: z.string() });
const Order = z.object({
  id: z.string(), status: z.string(), amount_inr: z.number(), paid: z.boolean(), placed_at: z.string().nullable(),
  items: z.array(z.object({ name: z.string(), quantity: z.number() })),
});
const mapOrder = (o: any): z.infer<typeof Order> => ({
  id: String(o._id), status: o.status, amount_inr: o.amount, paid: !!o.payment,
  placed_at: o.date ? new Date(o.date).toISOString() : null,
  items: (o.items ?? []).map((i: any) => ({ name: i.name, quantity: i.quantity })),
});
const Address = z.object({
  firstName: z.string().min(1), lastName: z.string().min(1), email: z.string().email(),
  street: z.string().min(1), city: z.string().min(1), state: z.string().min(1),
  zipcode: z.string().min(3), country: z.string().min(1), phone: z.string().min(7),
});

const fetchMenu = async (ctx: ToolContext) =>
  (await ctx.client.request<{ data: any[] }>("GET", "/api/food/list", { retry: true })).data;

// ---- tools ---------------------------------------------------------------
export const searchMenu = tool({
  name: "search_menu",
  description: "Search the QuickBite menu. Prices are in INR. Use the returned `id` with add_to_cart / place_order.",
  role: "any", write: false,
  input: z.object({
    query: z.string().max(100).optional().describe("Case-insensitive match on name or description"),
    category: z.string().max(50).optional().describe("Exact category, e.g. 'Salad'"),
    max_price_inr: z.number().positive().optional(),
    limit: z.number().int().min(1).max(50).default(20),
  }),
  output: z.object({ count: z.number(), items: z.array(MenuItem) }),
  handler: async (ctx, i) => {
    const q = i.query?.toLowerCase();
    const items = (await fetchMenu(ctx))
      .filter((f) => !q || f.name.toLowerCase().includes(q) || f.description.toLowerCase().includes(q))
      .filter((f) => !i.category || f.category.toLowerCase() === i.category.toLowerCase())
      .filter((f) => i.max_price_inr === undefined || f.price <= i.max_price_inr)
      .slice(0, i.limit)
      .map((f) => ({ id: String(f._id), name: f.name, description: f.description, price_inr: f.price, category: f.category }));
    return { count: items.length, items };
  },
});

export const getCart = tool({
  name: "get_cart",
  description: "Get the current user's cart as a map of item id to quantity.",
  role: "customer", write: false,
  input: z.object({}),
  output: z.object({ cart: z.record(z.number()) }),
  handler: async (ctx) => {
    const r = await ctx.client.request<{ cartData: Record<string, number> }>("POST", "/api/cart/get", { token: ctx.principal.token, retry: true });
    return { cart: Object.fromEntries(Object.entries(r.cartData ?? {}).filter(([, q]) => q > 0)) };
  },
});

export const addToCart = tool({
  name: "add_to_cart",
  description: "Add a menu item to the user's cart. NOT idempotent: calling twice adds twice.",
  role: "customer", write: true,
  input: z.object({ item_id: z.string().min(1), quantity: z.number().int().min(1).max(10).default(1) }),
  output: z.object({ item_id: z.string(), added: z.number() }),
  handler: async (ctx, i) => {
    const menu = await fetchMenu(ctx);
    if (!menu.some((f) => String(f._id) === i.item_id)) throw new ToolError("NOT_FOUND", `Menu item '${i.item_id}' does not exist.`);
    for (let n = 0; n < i.quantity; n++) // backend adds 1 per call; writes are never auto-retried
      await ctx.client.request("POST", "/api/cart/add", { token: ctx.principal.token, body: { itemId: i.item_id } });
    return { item_id: i.item_id, added: i.quantity };
  },
});

export const listMyOrders = tool({
  name: "list_my_orders",
  description: "List the current user's orders, newest first.",
  role: "customer", write: false,
  input: z.object({ limit: z.number().int().min(1).max(50).default(10) }),
  output: z.object({ orders: z.array(Order) }),
  handler: async (ctx, i) => {
    const r = await ctx.client.request<{ data: any[] }>("POST", "/api/order/userorders", { token: ctx.principal.token, retry: true });
    const orders = r.data.map(mapOrder).sort((a, b) => (b.placed_at ?? "").localeCompare(a.placed_at ?? "")).slice(0, i.limit);
    return { orders };
  },
});

export const getOrderStatus = tool({
  name: "get_order_status",
  description: "Get one of the current user's orders by id. Only the user's own orders are visible.",
  role: "customer", write: false,
  input: z.object({ order_id: z.string().min(1) }),
  output: Order,
  handler: async (ctx, i) => {
    const r = await ctx.client.request<{ data: any[] }>("POST", "/api/order/userorders", { token: ctx.principal.token, retry: true });
    const o = r.data.find((x) => String(x._id) === i.order_id); // scoped to caller by the backend: no cross-user leakage
    if (!o) throw new ToolError("NOT_FOUND", `Order '${i.order_id}' not found for this user.`);
    return mapOrder(o);
  },
});

export const placeOrder = tool({
  name: "place_order",
  description:
    "Create an order and return a Stripe payment link. The order is NOT paid until a human opens `payment_url` and pays; " +
    "agents cannot complete payment. Prices are looked up server-side; you only send item ids and quantities. " +
    "Pass a unique `idempotency_key` and reuse it if you must retry, so the order is never created twice.",
  role: "customer", write: true,
  input: z.object({
    idempotency_key: z.string().min(8).max(64),
    items: z.array(z.object({ item_id: z.string().min(1), quantity: z.number().int().min(1).max(20) })).min(1).max(20),
    address: Address,
  }),
  output: z.object({ order_subtotal_inr: z.number(), delivery_fee_inr: z.number(), total_inr: z.number(), payment_url: z.string(), replayed: z.boolean() }),
  handler: async (ctx, i) => {
    const hash = JSON.stringify({ items: i.items, address: i.address });
    const key = `${ctx.principal.id}:${i.idempotency_key}`;
    const prior = ctx.idempotency.get(key);
    if (prior) {
      if (prior.hash !== hash) throw new ToolError("CONFLICT", "idempotency_key was already used with different input.");
      return { ...(prior.result as any), replayed: true };
    }
    const menu = new Map((await fetchMenu(ctx)).map((f) => [String(f._id), f]));
    const lines = i.items.map((l) => {
      const f = menu.get(l.item_id);
      if (!f) throw new ToolError("NOT_FOUND", `Menu item '${l.item_id}' does not exist.`);
      return { ...f, quantity: l.quantity };
    });
    const subtotal = lines.reduce((s, l) => s + l.price * l.quantity, 0);
    const delivery = subtotal >= 200 ? 0 : 45; // mirrors backend/frontend rule
    const r = await ctx.client.request<{ session_url: string }>("POST", "/api/order/place", {
      token: ctx.principal.token, body: { items: lines, amount: subtotal + delivery, address: i.address },
    });
    const result = { order_subtotal_inr: subtotal, delivery_fee_inr: delivery, total_inr: subtotal + delivery, payment_url: r.session_url, replayed: false };
    ctx.idempotency.set(key, { hash, result });
    return result;
  },
});

export const adminListOrders = tool({
  name: "admin_list_orders",
  description: "ADMIN ONLY. List all orders, optionally filtered by status.",
  role: "admin", write: false,
  input: z.object({ status: z.enum(ORDER_STATUSES).optional(), limit: z.number().int().min(1).max(100).default(25) }),
  output: z.object({ orders: z.array(Order) }),
  handler: async (ctx, i) => {
    const r = await ctx.client.request<{ data: any[] }>("GET", "/api/order/list", { token: ctx.principal.token, retry: true });
    return { orders: r.data.map(mapOrder).filter((o) => !i.status || o.status === i.status).slice(0, i.limit) };
  },
});

export const adminUpdateOrderStatus = tool({
  name: "admin_update_order_status",
  description: "ADMIN ONLY. Set an order's status. Idempotent: setting the same status twice is harmless.",
  role: "admin", write: true,
  input: z.object({ order_id: z.string().min(1), status: z.enum(ORDER_STATUSES) }),
  output: z.object({ order_id: z.string(), status: z.string() }),
  handler: async (ctx, i) => {
    await ctx.client.request("POST", "/api/order/status", { token: ctx.principal.token, body: { orderId: i.order_id, status: i.status } });
    return { order_id: i.order_id, status: i.status };
  },
});

export const ALL_TOOLS: ToolDef[] = [
  searchMenu, getCart, addToCart, listMyOrders, getOrderStatus, placeOrder, adminListOrders, adminUpdateOrderStatus,
] as unknown as ToolDef[];
