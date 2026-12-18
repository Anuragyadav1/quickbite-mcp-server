# QuickBite MCP Server

An [MCP](https://modelcontextprotocol.io) server that exposes the QuickBite food-delivery backend to AI agents as
typed, permissioned, rate-limited, audited tools. It talks to the existing REST API over HTTP, so the backend stays untouched.

```
Agent / MCP client ──stdio──▶ quickbite-mcp-server ──HTTP+JWT──▶ QuickBite Express API ──▶ MongoDB / Stripe
                               │ authn → authz → rate limit → schema validation → handler → output check → audit
```

## Tools

| Tool                                 | Role     | Type  | Notes                                                                              |
| ------------------------------------ | -------- | ----- | ---------------------------------------------------------------------------------- |
| `search_menu`                        | any      | read  | filter by text / category / max price (INR)                                        |
| `get_cart`                           | customer | read  |                                                                                    |
| `add_to_cart`                        | customer | write | not idempotent; never auto-retried                                                 |
| `list_my_orders`, `get_order_status` | customer | read  | only the caller's orders                                                           |
| `place_order`                        | customer | write | server-side pricing, **idempotency key**, returns a Stripe link; agents cannot pay |
| `admin_list_orders`                  | admin    | read  |                                                                                    |
| `admin_update_order_status`          | admin    | write | idempotent                                                                         |

## Design decisions

- **Structured errors** `{code, message, retryable, retry_after_ms}` so agents know whether to retry. The backend returns HTTP 200 with `success:false`; the client maps that to real error codes.
- **Reads retry with backoff; writes never do** (a retried write could double-order). `place_order` is made safe to retry via an idempotency key (same key + same input replays, same key + different input is a `CONFLICT`).
- **Prices come from the menu, not the agent.** Agents send item ids and quantities only.
- **Least privilege:** role is derived from the JWT; admin tools are unreachable by customer tokens; payment is human-only.
- **Output schemas are enforced**, so upstream drift surfaces as an explicit error instead of garbage reaching the agent.
- **Audit log** (stderr, JSON): trace id, principal, role, tool, input _hash_ (no PII), outcome, latency.
- **Rate limits:** per-principal token bucket, stricter for writes.

## Run

Requires Node 20.6+ and a running QuickBite backend.

```bash
npm install && npm run build && npm test
```

Get a JWT by logging in to the backend (`POST /api/user/login` for a customer, `POST /api/user/admin-login` for an admin), then run:

```bash
QUICKBITE_API_URL=http://localhost:4000 QUICKBITE_TOKEN=<jwt> node dist/index.js
```

(or `node --env-file=.env dist/index.js` after copying `.env.example` to `.env`)

Claude Desktop / any MCP client config:

```json
{
  "mcpServers": {
    "quickbite": {
      "command": "node",
      "args": ["/abs/path/dist/index.js"],
      "env": {
        "QUICKBITE_API_URL": "http://localhost:4000",
        "QUICKBITE_TOKEN": "<jwt>"
      }
    }
  }
}
```

## Adding a tool

Define it with `tool({...})` in `src/tools.ts` (name, role, zod input/output, handler) and add it to `ALL_TOOLS`.
Authn, authz, limits, validation, audit and error mapping come for free from `executeTool`.

## Limitations

- Idempotency keys and rate-limit counters are in memory: they reset on restart and aren't shared across instances (a production version would use Redis).
- The server acts as one user per process (the configured token); there is no per-session login.
- It relies on the backend for final authorization; the role check here is an extra layer, not a replacement.
