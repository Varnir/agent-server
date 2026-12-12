import {agentBuild, createMcpHttpApp} from '../src/mcp-http.js';
import {buildTools, buildServerInstructions} from '../src/tools.js';
import type {VarnirClient} from '@varnir/chain-client';

/**
 * I2: the MCP HTTP transport (mcp-http.ts) had zero tests - not its
 * auth-before-parser ordering, not its error middleware, not the mandatory
 * token, not the (since-removed - see mcp-http.ts) host allowlist. Mirrors
 * rest.test.ts's pattern: a real listener on port 0, global `fetch`, this
 * repo's hand-rolled `check()` harness.
 */

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}

const TOKEN = 'x'.repeat(32);

const fake = {
  getIdentityStream: async () => ({name: 'test-identity'}),
  getBalances: async () => [{network: 'TRX-NILE', symbol: 'TRX', amount: '1'}],
} as unknown as VarnirClient;

const toolCtx = {client: fake, identity: 'identity-abc', network: 'TRX-NILE', publicKeyHex: 'PUBAGENT', mode: 'writes' as const, reason: 'test'};
const tools = buildTools(toolCtx);
const instructions = buildServerInstructions(toolCtx);

async function serve(build?: {version: string | null; commit: string | null}) {
  const app = createMcpHttpApp(tools, {token: TOKEN, instructions, build});
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const {port} = server.address() as {port: number};
  return {
    close: () => new Promise<void>(r => server.close(() => r())),
    call: (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init),
  };
}

// /health says which build this is (the operator console's Deploys page reads it): version and commit, both
// null rather than invented when unknown, and still no auth.
{
  const stamped = await serve({version: '1.2.3', commit: 'abc1234'});
  const h = await (await stamped.call('/health')).json() as Record<string, unknown>;
  check('health reports version and commit', h.ok === true && h.version === '1.2.3' && h.commit === 'abc1234', JSON.stringify(h));
  await stamped.close();

  const own = await serve();
  const real = await (await own.call('/health')).json() as Record<string, unknown>;
  check('health defaults to this package\'s own version', real.version === agentBuild({}).version && typeof real.version === 'string', JSON.stringify(real));
  await own.close();

  check('the commit is read from VARNIR_AGENT_SERVER_COMMIT', agentBuild({VARNIR_AGENT_SERVER_COMMIT: '95805f0e'}).commit === '95805f0e');
  check('an unstamped build has no commit', agentBuild({}).commit === null);
  for (const bad of ['dev', '95805', 'zzzzzzzz', '95805f0e; reboot', 'x'.repeat(41)]) {
    check(`"${bad}" is not a commit`, agentBuild({VARNIR_AGENT_SERVER_COMMIT: bad}).commit === null);
  }
}

// A valid MCP JSON-RPC initialize request, and the Accept/Content-Type
// headers the Streamable HTTP transport itself requires (independent of our
// own auth) - see @modelcontextprotocol/sdk's webStandardStreamableHttp.js.
const MCP_ACCEPT = 'application/json, text/event-stream';
const INITIALIZE_BODY = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'test-client', version: '1.0.0'}},
});

{
  const s = await serve();

  const health = await s.call('/health');
  check('health needs no auth', health.status === 200);

  check('a missing token is rejected', (await s.call('/mcp', {method: 'POST'})).status === 401);
  check('a wrong token is rejected',
    (await s.call('/mcp', {method: 'POST', headers: {authorization: `Bearer ${'y'.repeat(32)}`}})).status === 401);
  check('a malformed scheme is rejected',
    (await s.call('/mcp', {method: 'POST', headers: {authorization: TOKEN}})).status === 401);

  // Auth is mounted before express.json(): an unauthenticated caller must
  // never reach the body parser, so even a malformed body from one is
  // rejected by auth (401), never surfacing as a parser error.
  const unauthedBadBody = await s.call('/mcp', {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: '{bad',
  });
  check('an unauthenticated malformed body is 401, not a parser error', unauthedBadBody.status === 401);

  // An authenticated malformed body must get the structured JSON error,
  // never express's default handler (which echoes err.stack whenever
  // NODE_ENV isn't 'production' - nothing here sets it).
  const badBody = await s.call('/mcp', {
    method: 'POST',
    headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: MCP_ACCEPT},
    body: '{bad',
  });
  const badBodyText = await badBody.text();
  check('a malformed body from an authorised caller is 400', badBody.status === 400);
  check('a malformed body response is JSON, not an HTML/stack-trace page', (() => { try { JSON.parse(badBodyText); return true; } catch { return false; } })());
  check('a malformed body response does not leak a stack trace',
    !badBodyText.includes('.ts:') && !badBodyText.toLowerCase().includes(' at ') && !badBodyText.includes('node_modules'));

  // A correctly-authenticated loopback request must reach the transport
  // rather than being rejected outright - there is no host allowlist to
  // 403 it (see mcp-http.ts for why), and the mandatory bearer token above
  // is what actually gates this endpoint.
  const ok = await s.call('/mcp', {
    method: 'POST',
    headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', accept: MCP_ACCEPT},
    body: INITIALIZE_BODY,
  });
  const okText = await ok.text();
  check('a correctly-authenticated request reaches the transport, not a 401/403', ok.status === 200, `status was ${ok.status}: ${okText}`);
  check('the transport response is valid JSON-RPC, not a Host-header rejection',
    !okText.includes('Invalid Host header'));

  // What the client is told at connection time. The server used to send
  // `{name: 'varnir'}` and nothing else, leaving an assistant to infer from
  // tool names alone whose funds these were and who had authorised the
  // connection - and at least one declined the READ tools on that inference.
  // Assert the framing actually crosses the wire, not merely that we built it.
  const body = okText.includes('data:')
    ? okText.split('data:').pop()!.trim()   // SSE framing
    : okText;
  let init: {result?: {instructions?: string}} = {};
  try { init = JSON.parse(body); } catch { /* asserted below */ }
  check('initialize carries server instructions', typeof init.result?.instructions === 'string',
    `instructions were ${JSON.stringify(init.result?.instructions)?.slice(0, 80)}`);
  check('those instructions name the identity being acted for',
    init.result?.instructions?.includes('identity-abc') === true);
  check('those instructions say the assistant cannot approve its own proposal',
    /never approve your own/.test(init.result?.instructions ?? ''));

  await s.close();
}

if (failed > 0) { console.error(`\n${failed} mcp-http check(s) failed`); process.exit(1); }
console.log('\nAll mcp-http checks passed');
