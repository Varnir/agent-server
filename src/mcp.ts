import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {ToolDef} from './tools.js';

/**
 * Adapt the tool layer to MCP. Every handler already returns a structured
 * result or a structured failure, so this only has to serialise: a tool never
 * throws past here, which is what keeps a policy rejection legible to the
 * assistant instead of surfacing as a transport error.
 */
export function createMcpServer(tools: ToolDef[], instructions?: string): McpServer {
  const server = new McpServer({name: 'varnir', version: '0.1.0'}, {instructions});
  for (const t of tools) {
    server.registerTool(
      t.name,
      {
        title: t.title,
        description: t.description,
        inputSchema: t.inputSchema,
        // Derived from `write`, never hand-maintained per tool - a second
        // list would drift from the one that actually decides whether a
        // handler signs. `readOnlyHint` is the load-bearing one: without it
        // a client cannot tell get_balances apart from send, and assistants
        // have declined to call even the reads on the assumption that
        // everything on a server like this moves money.
        annotations: {
          readOnlyHint: !t.write,
          destructiveHint: t.write,
          // A second send is a second transfer, and a second order is a
          // second order. Nothing here is safe to retry blindly.
          idempotentHint: false,
          // Every call reaches a public ledger or gateway, not local state.
          openWorldHint: true,
        },
      },
      async (args: Record<string, unknown>) => {
        const result = await t.handler(args ?? {});
        return {content: [{type: 'text' as const, text: JSON.stringify(result, null, 2)}]};
      },
    );
  }
  return server;
}
