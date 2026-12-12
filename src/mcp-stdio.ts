import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {createMcpServer} from './mcp.js';
import type {ToolDef} from './tools.js';

/**
 * stdio needs no authentication: the client is a local process the operator
 * launched, and the credential is the environment it was given. The MCP spec
 * says as much - stdio servers take credentials from the environment rather
 * than implementing the OAuth framework.
 *
 * Nothing may write to stdout while this is running; stdout IS the protocol.
 */
export async function serveStdio(tools: ToolDef[], instructions?: string): Promise<void> {
  await createMcpServer(tools, instructions).connect(new StdioServerTransport());
}
