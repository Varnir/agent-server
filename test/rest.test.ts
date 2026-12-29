import {REST_METHODS} from '../src/rest-methods.js';
import {createRestApp} from '../src/rest.js';
import {VarnirError, type VarnirClient} from '@varnir/chain-client';
import type {ServerConfig} from '../src/config.js';

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}

const TOKEN = 'x'.repeat(32);
const fake = {
  getBalances: async () => [{symbol: 'TRX', amount: '1'}],
  getWallet: async () => ({id: 'w1'}),
  send: async () => ({umid: 'UMID1', wallet: {id: 'w1'}}),
  marketOrder: async () => { throw new VarnirError('NODE_UNREACHABLE', 'no node answered'); },
  listTokens: async () => { throw new VarnirError('NODE_UNREACHABLE', 'no node answered'); },
  quoteTenantFee: async () => null, // a hub sender: send quotes the provider fee first
} as unknown as VarnirClient;

// --- the allowlist must not contain key management ---
const names = new Set(REST_METHODS.map(m => m.name));
for (const banned of ['addKey', 'removeKey', 'setApprovalThreshold']) {
  check(`REST does not expose ${banned}`, !names.has(banned));
}
// C2/I1: confirmTransfer had no reject path - `{approve:false}` was passed
// into an `options` slot the SDK ignores, so a caller trying to DECLINE a
// held transfer released it instead. listPendingApprovals paired with it lets
// a verifier/dual key release a co-sign-band proposal it did not raise,
// skipping its own spend policy entirely. Both must stay absent from REST.
for (const banned of ['confirmTransfer', 'listPendingApprovals']) {
  check(`REST does not expose ${banned}`, !names.has(banned));
}
check('REST is broad - it exposes at least 20 methods', REST_METHODS.length >= 20);
check('REST exposes getBalances', names.has('getBalances'));
check('REST exposes send', names.has('send'));
check('send is classified as a write', REST_METHODS.find(m => m.name === 'send')?.write === true);
check('getBalances is classified as a read', REST_METHODS.find(m => m.name === 'getBalances')?.write === false);
check('getWallet is classified as a write - it can sign an AssignOwner transaction',
  REST_METHODS.find(m => m.name === 'getWallet')?.write === true);

// --- app behaviour over a real listener ---
function config(over: Partial<ServerConfig['restApi'] & object> = {}): ServerConfig {
  return {
    privateKeyHex: 'aa', identity: 'SECRET-IDENTITY-XYZ', network: 'testnet', allowUnscopedKey: false,
    mcpStdio: false, mcpHttp: {enabled: false},
    restApi: {enabled: true, host: '127.0.0.1', port: 0, token: TOKEN, writes: false, remote: false, ...over},
  } as ServerConfig;
}

async function serve(cfg: ServerConfig, mode: 'writes' | 'read-only' = 'writes') {
  const app = createRestApp({client: fake, config: cfg, mode});
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const {port} = server.address() as {port: number};
  return {
    port,
    close: () => new Promise<void>(r => server.close(() => r())),
    call: (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init),
  };
}

{
  const s = await serve(config());
  const health = await s.call('/v1/health');
  const healthBody = await health.json() as Record<string, unknown>;
  check('health needs no auth', health.status === 200);
  check('health does not leak the identity', !JSON.stringify(healthBody).includes('SECRET-IDENTITY-XYZ'));

  check('a missing token is rejected', (await s.call('/v1/getBalances', {method: 'POST'})).status === 401);
  check('a wrong token is rejected',
    (await s.call('/v1/getBalances', {method: 'POST', headers: {authorization: `Bearer ${'y'.repeat(32)}`}})).status === 401);
  check('a malformed scheme is rejected',
    (await s.call('/v1/getBalances', {method: 'POST', headers: {authorization: TOKEN}})).status === 401);

  // I5: an unauthenticated caller sending a malformed body must be rejected
  // by auth (401) and never reach express.json() at all - auth is mounted
  // before the parser precisely so this can't fall through to a stack trace.
  const unauthedBadBody = await s.call('/v1/getBalances', {method: 'POST', headers: {'content-type': 'application/json'}, body: '{bad'});
  check('an unauthenticated malformed body is 401, not a parser error', unauthedBadBody.status === 401);

  const ok = await s.call('/v1/getBalances', {method: 'POST', headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json'}, body: '{}'});
  check('an authorised read succeeds', ok.status === 200);

  // I5: an authenticated caller's malformed body must get the structured
  // JSON error, never express's default handler (which echoes err.stack -
  // absolute paths, the operator's username, express internals - whenever
  // NODE_ENV isn't 'production', which nothing here sets).
  const badBody = await s.call('/v1/getBalances', {method: 'POST', headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json'}, body: '{bad'});
  const badBodyText = await badBody.text();
  check('a malformed body from an authorised caller is 400', badBody.status === 400);
  check('a malformed body response is JSON, not an HTML/stack-trace page', (() => { try { JSON.parse(badBodyText); return true; } catch { return false; } })());
  check('a malformed body response does not leak a stack trace', !badBodyText.includes('.ts:') && !badBodyText.toLowerCase().includes('at ') && !badBodyText.includes('node_modules'));

  const writeOff = await s.call('/v1/send', {method: 'POST', headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json'}, body: JSON.stringify({chain: 'niles', to: 'T', amount: '1'})});
  check('writes are refused when VARNIR_HTTP_API_WRITES is off', writeOff.status === 403);

  const getWalletOff = await s.call('/v1/getWallet', {method: 'POST', headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json'}, body: JSON.stringify({chain: 'niles'})});
  check('getWallet is refused when VARNIR_HTTP_API_WRITES is off - it can assign a wallet', getWalletOff.status === 403);

  const unknown = await s.call('/v1/notAMethod', {method: 'POST', headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json'}, body: '{}'});
  check('an unlisted method is 404, not dispatched', unknown.status === 404);

  const banned = await s.call('/v1/addKey', {method: 'POST', headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json'}, body: '{}'});
  check('addKey is 404 over REST', banned.status === 404);

  const confirmTransfer = await s.call('/v1/confirmTransfer', {method: 'POST', headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json'}, body: JSON.stringify({id: 'p1', approve: false})});
  check('POST /v1/confirmTransfer is 404, not a decline that actually confirms', confirmTransfer.status === 404);

  const listPendingApprovals = await s.call('/v1/listPendingApprovals', {method: 'POST', headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json'}, body: '{}'});
  check('POST /v1/listPendingApprovals is 404', listPendingApprovals.status === 404);

  await s.close();
}

{
  const s = await serve(config({writes: true}), 'read-only');
  const roWrite = await s.call('/v1/send', {method: 'POST', headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json'}, body: JSON.stringify({chain: 'niles', to: 'T', amount: '1'})});
  check('read-only mode refuses writes even when writes are enabled', roWrite.status === 403);
  await s.close();
}

{
  const s = await serve(config({writes: true}));
  const w = await s.call('/v1/send', {method: 'POST', headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json'}, body: JSON.stringify({chain: 'niles', to: 'T', amount: '1'})});
  check('an enabled write succeeds', w.status === 200);
  const deaf = async (name: string) => {
    const r = await s.call(`/v1/${name}`, {method: 'POST', headers: {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json'}, body: '{}'});
    return {status: r.status, error: ((await r.json()) as {error: {code: string; retryable: boolean}}).error};
  };
  const lostWrite = await deaf('marketOrder');
  check('a write no node answered is 409 OUTCOME_UNKNOWN, not retryable', lostWrite.status === 409 && lostWrite.error.code === 'OUTCOME_UNKNOWN' && lostWrite.error.retryable === false, JSON.stringify(lostWrite));
  const lostRead = await deaf('listTokens');
  check('a read no node answered stays 503 NODE_UNREACHABLE, retryable', lostRead.status === 503 && lostRead.error.code === 'NODE_UNREACHABLE' && lostRead.error.retryable === true, JSON.stringify(lostRead));
  await s.close();
}

// --- prediction markets: the opt-in methods are absent unless VARNIR_MARKETS_OPT_IN_TOOLS is on ---
{
  const OPT_IN = ['markets.resolveVote', 'markets.dispute', 'markets.joinMarkets', 'markets.leaveMarkets'];
  check('the opt-in market methods are flagged optIn', OPT_IN.every(n => REST_METHODS.find(m => m.name === n)?.optIn === true));
  check('the opt-in market methods are writes', OPT_IN.every(n => REST_METHODS.find(m => m.name === n)?.write === true));
  check('markets.placeOrder is a write and not opt-in', REST_METHODS.find(m => m.name === 'markets.placeOrder')?.write === true && !REST_METHODS.find(m => m.name === 'markets.placeOrder')?.optIn);
  check('markets.getMarket is a read', REST_METHODS.find(m => m.name === 'markets.getMarket')?.write === false);
  check('REST maps no market signOrder/postOrder bypass', !names.has('markets.signOrder') && !names.has('markets.postOrder'));

  const auth = {authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json'};
  const body = JSON.stringify({marketId: 'a'.repeat(64)});
  const off = await serve(config({writes: true}));
  const listed = await (await off.call('/v1/methods', {headers: auth})).json() as {methods: {name: string}[]};
  check('by default /v1/methods lists no opt-in market method', !listed.methods.some(m => OPT_IN.includes(m.name)));
  check('by default /v1/methods lists markets.placeOrder', listed.methods.some(m => m.name === 'markets.placeOrder'));
  check('by default POST /v1/markets.dispute is 404', (await off.call('/v1/markets.dispute', {method: 'POST', headers: auth, body})).status === 404);
  await off.close();

  const disputes: unknown[] = [];
  const marketsFake = {markets: {dispute: async (id: string) => { disputes.push(id); return {umid: 'UMID-DISPUTE'}; }}} as unknown as VarnirClient;
  const app = createRestApp({client: marketsFake, config: {...config({writes: true}), marketsOptInTools: true}, mode: 'writes'});
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const {port} = server.address() as {port: number};
  const r = await fetch(`http://127.0.0.1:${port}/v1/markets.dispute`, {method: 'POST', headers: auth, body});
  check('with the opt-in on, POST /v1/markets.dispute reaches the SDK', r.status === 200 && disputes.length === 1 && disputes[0] === 'a'.repeat(64));
  await new Promise<void>(res => server.close(() => res()));
}

// --- test sweep 2 (2026-11-14): trying to break the REST gates ---
{
  const seen: Record<string, unknown[]> = {};
  const recording = new Proxy({}, {
    // quoteTenantFee answers null (a hub sender), as send reads it before signing.
    get: (_t, name: string) => async (...a: unknown[]) => { (seen[name] ??= []).push(a); return name === 'quoteTenantFee' ? null : {ok: name}; },
  }) as unknown as VarnirClient;
  const app = createRestApp({client: recording, config: config({writes: true}), mode: 'writes'});
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  const {port} = server.address() as {port: number};
  const call = (path: string, headers: Record<string, string>, body = '{}') => fetch(`http://127.0.0.1:${port}${path}`, {method: 'POST', headers: {'content-type': 'application/json', ...headers}, body});
  const auth = {authorization: `Bearer ${TOKEN}`};

  // bearer variants: each a 401, and nothing reached the client
  for (const [what, value] of [
    ['a lower-case scheme', `bearer ${TOKEN}`],
    ['two spaces after the scheme', `Bearer  ${TOKEN}`],
    ['the token with one more character', `Bearer ${TOKEN}x`],
    ['the token less its last character', `Bearer ${TOKEN.slice(0, -1)}`],
    ['the token twice', `Bearer ${TOKEN},Bearer ${TOKEN}`],
    ['Basic auth with the token', `Basic ${Buffer.from(`x:${TOKEN}`).toString('base64')}`],
    ['an empty Bearer', 'Bearer '],
  ] as const) {
    check(`REST: ${what} is 401`, (await call('/v1/getBalances', {authorization: value})).status === 401);
  }
  check('REST: no bearer variant reached the client', Object.keys(seen).length === 0, JSON.stringify(Object.keys(seen)));

  // method names that are properties of every object are not methods
  for (const name of ['__proto__', 'constructor', 'hasOwnProperty', 'toString', 'valueOf', 'addKey', 'removeKey', 'setApprovalThreshold', 'markets.signOrder', 'markets', 'getWallet.call']) {
    check(`REST: POST /v1/${name} is 404`, (await call(`/v1/${encodeURIComponent(name)}`, auth)).status === 404);
  }
  // a percent-encoded name is the name: the same write gates apply to it
  check('REST: /v1/%73end is send (dispatched, a write)', (await call('/v1/%73end', auth, JSON.stringify({chain: 'niles', to: 'T', amount: '1'}))).status === 200 && seen.send?.length === 1);

  // a posted `repeat` never reaches the SDK, whether as a field or smuggled through __proto__
  await call('/v1/transferOnLedger', auth, '{"to":"x","amount":"1","repeat":true}');
  await call('/v1/transferOnLedger', auth, '{"to":"x","amount":"1","__proto__":{"repeat":true}}');
  const sent = (seen.transferOnLedger ?? []).map(a => (a as unknown[])[0] as Record<string, unknown>);
  check('REST: transferOnLedger twice', sent.length === 2);
  check('REST: neither carries repeat, own or inherited', sent.every(o => !('repeat' in o) && (o as {repeat?: unknown}).repeat === undefined), JSON.stringify(sent));
  check('REST: the prototype of what reaches the SDK is untouched', sent.every(o => Object.getPrototypeOf(o) === Object.prototype) && ({} as {repeat?: unknown}).repeat === undefined);

  // an array or a bare string body is not an object of arguments: no crash, a structured answer
  const arr = await call('/v1/getBalances', auth, '[1,2,3]');
  check('REST: an array body gets a JSON answer, not a stack', arr.headers.get('content-type')?.includes('application/json') === true);
  const str = await call('/v1/getBalances', auth, '"x"');
  check('REST: a bare JSON string is a 400 (strict JSON objects only)', str.status === 400);
  // a body over 1 MB from an authorised caller: 413, structured
  const big = await call('/v1/getBalances', auth, JSON.stringify({pad: 'x'.repeat(1_100_000)}));
  const bigText = await big.text();
  check('REST: a body over the 1 MB limit is 413 with a JSON error', big.status === 413 && (() => { try { return typeof JSON.parse(bigText).error?.code === 'string'; } catch { return false; } })(), bigText.slice(0, 200));
  await new Promise<void>(res => server.close(() => res()));
}

if (failed > 0) { console.error(`\n${failed} rest check(s) failed`); process.exit(1); }
console.log('\nAll rest checks passed');
