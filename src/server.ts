import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { executeTool, type Deps } from "./execute.js";
import { ALL_TOOLS } from "./tools.js";

export function buildServer(deps: Deps) {
  const server = new McpServer({ name: "quickbite-mcp-server", version: "0.1.0" });
  for (const t of ALL_TOOLS) {
    server.registerTool(
      t.name,
      {
        description: t.description,
        inputSchema: (t.input as any).shape,
        annotations: { readOnlyHint: !t.write, destructiveHint: false, openWorldHint: false },
      },
      async (args: unknown) => {
        const r = await executeTool(t, deps, args);
        const body = r.ok ? { trace_id: r.trace_id, ...(r.data as object) } : { trace_id: r.trace_id, error: r.error };
        return { content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }], isError: !r.ok };
      },
    );
  }
  return server;
}
