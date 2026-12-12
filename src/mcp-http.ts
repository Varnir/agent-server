import express from 'express';
import {randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {createMcpServer} from './mcp.js';
import {tokenMatches} from './bearer.js';
import {classifyBodyError} from './tool-error.js';
import {log} from './log.js';
import type {ToolDef} from './tools.js';

/**
 * Streamable HTTP, for clients that cannot launch a local process - notably
 * ChatGPT, which requires a publicly reachable HTTPS endpoint. Stateless
 * (`sessionIdGenerator: undefined`): a fresh server and transport per request,
 * so there is no session state to leak between callers.
 *
 * `opts.token` is mandatory here (see config.ts's I4 fix): VARNIR_MCP_HTTP=on
 * alone used to put the full write set on loopback with no authentication at
 * all - any other local user or process on a shared host could move funds.
 *
 * There is deliberately no `enableDnsRebindingProtection`/`allowedHosts`
 * here. That option was tried and removed - not patched - for a specific
 * reason:
 *
 * The SDK's `allowedHosts` check is an exact `includes(hostHeader)` match
 * against the literal `Host` header a client sends
 * (@modelcontextprotocol/sdk/dist/esm/server/webStandardStreamableHttp.js).
 * Such a list can only ever be built from what THIS PROCESS is bound to
 * (`opts.host`/`opts.port`) - and for the loopback deployments this was
 * meant to guard, that is provably not what every legitimate client sends:
 *
 *   - `::1` needs the bracketed form `[::1]:port` in the list - fixable,
 *     and was simply missing.
 *   - a client talking to port 80/443 omits the default port in its Host
 *     header - also fixable, and also simply missing.
 *   - a client reaching this process through a remapped or tunnelled port
 *     (`docker -p 9000:8787`, `ssh -L 9000:localhost:8787`) sends
 *     `Host: localhost:9000`. This process is bound to 8787 and has no
 *     channel to learn that "9000" exists anywhere - Docker's port mapping
 *     and a raw ssh -L tunnel both happen entirely outside this process.
 *     No `allowedHosts` list built from `opts.host`/`opts.port` can ever
 *     contain the port such a client will present; this is not a derivation
 *     bug to fix, it is information the server does not have and cannot
 *     obtain.
 *
 * Since that third case can never be fixed by any allowlist derived this
 * way, and a bare 403 with nothing beyond "Invalid Host header" in the
 * JSON-RPC response is a worse failure mode than no DNS-rebinding guard at
 * all (silent, undiagnosable breakage of an otherwise fully-supported
 * deployment), the option is removed rather than patched. What actually
 * gates this endpoint is the mandatory bearer token (config.ts's I4 fix:
 * timing-safe, >=32 characters, required even on loopback) - and unlike the
 * ambient/cookie authority DNS-rebinding protection exists to defend, a
 * bearer token is never attached automatically by a browser. A rebinding
 * attacker's page has no way to obtain it, so the token already denies the
 * attack this option existed to guard against.
 */
/**
 * What `/health` says about this build, for the operator console's Deploys page: the package version (read from the
 * package.json beside this file's package) and the commit the deployer stamped, if any. The commit comes from
 * VARNIR_AGENT_SERVER_COMMIT, set at build or deploy time (a 7-40 hex sha, optionally `-dirty`); this package is
 * installed from npm, so nothing else can know it. Anything that is not a version or a sha reads as null.
 */
export function agentBuild(env: NodeJS.ProcessEnv = process.env): {version: string | null; commit: string | null} {
  let version: string | null = null;
  try {
    const v = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {version?: unknown}).version;
    if (typeof v === 'string' && /^\d{1,4}(\.\d{1,4}){1,3}(-[0-9A-Za-z.]{1,20})?$/.test(v)) version = v;
  } catch {
    // Not readable: the console says "not reported".
  }
  const raw = env.VARNIR_AGENT_SERVER_COMMIT?.trim();
  return {version, commit: raw && /^[0-9a-f]{7,40}(-dirty)?$/.test(raw) ? raw : null};
}

export function createMcpHttpApp(tools: ToolDef[], opts: {token: string; instructions?: string; build?: {version: string | null; commit: string | null}}): express.Express {
  const app = express();

  // Auth before the body parser: an unauthenticated caller must not be able
  // to reach express.json() at all, and a malformed body from an
  // unauthenticated caller must never reach express's default error handler
  // (which echoes err.stack whenever NODE_ENV isn't 'production' - nothing
  // here sets it). See rest.ts for the same ordering.
  const authorise: express.RequestHandler = (req, res, next) => {
    const header = req.header('authorization') ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!presented || !tokenMatches(presented, opts.token)) {
      res.status(401).json({error: 'unauthorized'});
      return;
    }
    next();
  };

  app.post('/mcp', authorise, express.json({limit: '1mb'}), async (req, res, next) => {
    try {
      // Stateless: a fresh server+transport per request, so there is no
      // session state to leak between callers. The SDK requires it too
      // (@modelcontextprotocol/sdk 1.32): a stateless transport refuses a
      // second request, and Protocol.connect throws "Already connected to a
      // transport" while another request holds the server, so one shared
      // server would serialise or break concurrent callers. The tool list is
      // built once at startup; only the registration is per request.
      const transport = new StreamableHTTPServerTransport({sessionIdGenerator: undefined});
      res.on('close', () => { void transport.close(); });
      await createMcpServer(tools, opts.instructions).connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      // Express 4 does not forward a rejection from an async handler to
      // error middleware on its own - an uncaught one here becomes an
      // unhandled rejection and kills the process (e.g. the SDK's own
      // "Stateless transport cannot be reused across requests").
      next(e);
    }
  });

  app.get('/health', (_req, res) => { res.json({ok: true, id: randomUUID(), ...(opts.build ?? agentBuild())}); });

  // Structured JSON errors, never express's default HTML/stack-trace handler.
  // Must be declared after the routes/middleware it protects.
  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    // Once a response has started, express's contract is to delegate to the
    // default handler rather than write again - calling res.status() after
    // headers are sent throws and drops the socket opaquely.
    if (res.headersSent) { next(err); return; }
    const {status, code, message} = classifyBodyError(err);
    res.status(status).json({error: {code, message}});
  });

  return app;
}

export async function serveMcpHttp(tools: ToolDef[], opts: {port: number; host: string; token: string; instructions?: string}): Promise<void> {
  const app = createMcpHttpApp(tools, {token: opts.token, instructions: opts.instructions});

  await new Promise<void>((resolve, reject) => {
    const server = app.listen(opts.port, opts.host, () => {
      log.info(`MCP Streamable HTTP listening on ${opts.host}:${opts.port}/mcp (bearer required)`);
      resolve();
    });
    server.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        reject(new Error(`MCP HTTP bind failed on ${opts.host}:${opts.port}: address already in use (another process may be listening on that port).`));
      } else {
        reject(new Error(`MCP HTTP bind failed on ${opts.host}:${opts.port}: ${err.message}`));
      }
    });
  });
}
