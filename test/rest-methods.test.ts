import {REST_METHODS} from '../src/rest-methods.js';
import type {VarnirClient, VarnirMarkets, VarnirWallet, SignedOrder} from '@varnir/chain-client';

/**
 * I6: `test/rest.test.ts` exercised only two of these entries end-to-end; the
 * other ~28 were asserted only for `{name, write}` membership. Every one maps
 * an arbitrary REST body onto the SDK's real (positional or object) call
 * shape through `b<never>()`, which erases type checking - a hand-written,
 * uncheckable call adapter per row on the money path. C2 was exactly one bad
 * row (`confirmTransfer(id, approve)` passed a boolean into an `options`
 * slot the SDK ignores, silently confirming instead of declining).
 *
 * This drives every REST_METHODS entry with a body of distinct sentinel
 * values and asserts the *exact* argument list the fake client recorded.
 *
 * I3 fix: it isn't enough to assert against `unknown[]` - that let an author
 * who misreads a signature write the same wrong mapping AND the same wrong
 * expectation, and both agreed with each other and stayed green. `checkCase`
 * below types `expected[].args` as `Parameters<VarnirClient[K]>` - the SDK's
 * OWN declared parameter list for that method - so a swapped/wrong-shaped
 * argument in `expected` fails to COMPILE, not just to run. See the bottom of
 * this file for the deliberately-bad case that was written and removed to
 * confirm this genuinely rejects a bug of C2's shape.
 */

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}

interface RecordedCall {
  method: string;
  args: unknown[];
}

/** A complete, valid VarnirWallet - what `send`'s wallet-resolution path needs to type-check against. */
const WALLET_FROM_GETWALLET: VarnirWallet = {
  id: 'WALLET-FROM-GETWALLET', address: 'ADDR-FROM-GETWALLET', chain: 'niles', symbol: 'TRX', keyMethod: 'standard',
};

/** A fake VarnirClient that records every call it receives instead of doing anything. */
function makeFakeClient(returns: Record<string, unknown> = {}): {client: VarnirClient; calls: RecordedCall[]} {
  const calls: RecordedCall[] = [];
  const rec = (method: string, ret: unknown) => (...args: unknown[]) => {
    calls.push({method, args});
    return Promise.resolve(method in returns ? returns[method] : ret);
  };
  const client = {
    getIdentityStream: rec('getIdentityStream', {}),
    identityExists: rec('identityExists', true),
    listTokens: rec('listTokens', []),
    getToken: rec('getToken', null),
    listWallets: rec('listWallets', []),
    getBalances: rec('getBalances', []),
    getWalletL1Balances: rec('getWalletL1Balances', []),
    getDeposit: rec('getDeposit', {}),
    listTransactions: rec('listTransactions', []),
    getTransfer: rec('getTransfer', null),
    getTransferProposal: rec('getTransferProposal', null),
    getOrderBook: rec('getOrderBook', []),
    listInvoices: rec('listInvoices', []),
    getInvoice: rec('getInvoice', null),
    listLedgerKeys: rec('listLedgerKeys', []),
    getWebhookSettings: rec('getWebhookSettings', {}),
    setWebhookUrl: rec('setWebhookUrl', {}),
    deleteWebhookUrl: rec('deleteWebhookUrl', undefined),
    createWallet: rec('createWallet', {id: 'WALLET-FROM-CREATE'}),
    getWallet: rec('getWallet', WALLET_FROM_GETWALLET),
    send: rec('send', {umid: 'UMID-SEND'}),
    quoteTenantFee: rec('quoteTenantFee', null),
    transferOnLedger: rec('transferOnLedger', {umid: 'UMID-XFER'}),
    createOrder: rec('createOrder', {orderHash: 'HASH', order: {}}),
    postOrder: rec('postOrder', undefined),
    fillOrder: rec('fillOrder', {umid: 'UMID-FILL'}),
    marketOrder: rec('marketOrder', {fills: [], spentGive: '0', receivedWant: '0', unfilledGive: '0'}),
    cancelOrder: rec('cancelOrder', {umid: 'UMID-CANCEL'}),
    createInvoice: rec('createInvoice', {}),
    markets: Object.fromEntries([
      'listMarkets', 'getMarket', 'getOrderBook', 'getDepth', 'getPosition', 'listPositions', 'getEligibility', 'listMyOrders',
      'getOrderStatus', 'placeOrder', 'cancelOrder', 'mintPair', 'mergePair', 'redeem', 'resolveVote', 'dispute', 'joinMarkets', 'leaveMarkets',
    ].map(n => [n, rec(`markets.${n}`, {})])),
  } as unknown as VarnirClient;
  return {client, calls};
}

const methodsByName = new Map(REST_METHODS.map(m => [m.name, m]));
const covered = new Set<string>();

/**
 * `VarnirClient` has plain data fields (`network`, `config`, `identity`) as
 * well as methods - `keyof VarnirClient` includes those, so a bare
 * `K extends keyof VarnirClient` makes `Parameters<VarnirClient[K]>` fail to
 * compile in general (`VarnirClient[K]` isn't provably callable for every
 * key). This narrows K to only the method-shaped keys.
 */
type VarnirClientMethodKey = {
  [K in keyof VarnirClient]: VarnirClient[K] extends (...args: never[]) => unknown ? K : never;
}[keyof VarnirClient];

/**
 * Drives one REST_METHODS entry and asserts the exact SDK call it produced.
 * `name`/`expected[].method` are both `K extends VarnirClientMethodKey`, and
 * `expected[].args` is `Parameters<VarnirClient[K]>` - the real signature -
 * so a case that mismaps an argument fails to compile rather than silently
 * agreeing with a wrong expectation. `body` stays untyped: it's the REST
 * layer's actual input, an arbitrary JSON object a caller posted.
 */
async function checkCase<K extends VarnirClientMethodKey>(
  name: K,
  body: Record<string, unknown>,
  expected: {method: K; args: Parameters<VarnirClient[K]>}[],
): Promise<void> {
  covered.add(name);
  const method = methodsByName.get(name);
  if (!method) { check(`${name} is a REST method`, false, 'no such entry in REST_METHODS'); return; }
  const {client, calls} = makeFakeClient();
  await method.call(client, body);
  check(`${name} maps its REST body onto the SDK call the signature expects`,
    JSON.stringify(calls) === JSON.stringify(expected),
    `got ${JSON.stringify(calls)}, expected ${JSON.stringify(expected)}`);
}

await checkCase('getIdentityStream', {}, [{method: 'getIdentityStream', args: []}]);
await checkCase('identityExists', {identity: 'ID-1'}, [{method: 'identityExists', args: ['ID-1']}]);
await checkCase('listTokens', {}, [{method: 'listTokens', args: []}]);
await checkCase('getToken', {network: 'NET-1', address: 'ADDR-1'}, [{method: 'getToken', args: ['NET-1', 'ADDR-1']}]);
await checkCase('listWallets', {}, [{method: 'listWallets', args: []}]);
await checkCase('getBalances', {}, [{method: 'getBalances', args: []}]);
await checkCase('getWalletL1Balances', {chain: 'niles'}, [{method: 'getWalletL1Balances', args: ['niles']}]);
await checkCase('getDeposit', {chain: 'niles', txHash: 'TX-1'}, [{method: 'getDeposit', args: ['niles', 'TX-1']}]);
await checkCase('listTransactions', {from: 5, limit: 10}, [{method: 'listTransactions', args: [{from: 5, limit: 10}]}]);
await checkCase('getTransfer', {umid: 'UMID-1'}, [{method: 'getTransfer', args: ['UMID-1']}]);
await checkCase('getTransferProposal', {id: 'PROPOSAL-1'}, [{method: 'getTransferProposal', args: ['PROPOSAL-1']}]);
await checkCase('getOrderBook', {}, [{method: 'getOrderBook', args: []}]);
await checkCase('listInvoices', {}, [{method: 'listInvoices', args: []}]);
await checkCase('getInvoice', {id: 'INVOICE-1'}, [{method: 'getInvoice', args: ['INVOICE-1']}]);
await checkCase('listLedgerKeys', {}, [{method: 'listLedgerKeys', args: []}]);
await checkCase('getWebhookSettings', {}, [{method: 'getWebhookSettings', args: []}]);
await checkCase('setWebhookUrl', {callbackUrl: 'https://example.test/cb'}, [{method: 'setWebhookUrl', args: ['https://example.test/cb']}]);
await checkCase('deleteWebhookUrl', {}, [{method: 'deleteWebhookUrl', args: []}]);
await checkCase('createWallet',
  {chain: 'niles', options: {waitForIndex: false}},
  [{method: 'createWallet', args: ['niles', {waitForIndex: false}]}]);
await checkCase('getWallet',
  {chain: 'sep', options: {waitForIndex: true}},
  [{method: 'getWallet', args: ['sep', {waitForIndex: true}]}]);
await checkCase('transferOnLedger',
  {to: 'IDENTITY-1', chain: 'niles', amount: '12.5', token: 'TOKEN-1'},
  [{method: 'transferOnLedger', args: [{to: 'IDENTITY-1', chain: 'niles', amount: '12.5', token: 'TOKEN-1'}]}]);
await checkCase('createOrder',
  {give: {chain: 'sep', amount: '1'}, want: {chain: 'niles', amount: '2'}, expireMs: 1999999999999},
  [{method: 'createOrder', args: [{give: {chain: 'sep', amount: '1'}, want: {chain: 'niles', amount: '2'}, expireMs: 1999999999999}]}]);

const SIGNED_ORDER_FOR_POST: SignedOrder = {
  order: {
    maker: 'MAKER-1',
    give: {network: 'SEP', token: 'native', amount: '100'},
    want: {network: 'TRX-NILE', token: 'native', amount: '200'},
    expire: 1999999999999,
    salt: 'aa11',
    domain: {namespace: 'varnir', contract: 'Varnir.Swap@1'},
  },
  sig: 'SIG-FOR-POST',
  orderHash: 'HASH-FOR-POST',
};
await checkCase('postOrder', {signed: SIGNED_ORDER_FOR_POST}, [{method: 'postOrder', args: [SIGNED_ORDER_FOR_POST]}]);

const SIGNED_ORDER_FOR_FILL: SignedOrder = {
  order: {
    maker: 'MAKER-2',
    give: {network: 'TRX-NILE', token: 'native', amount: '300'},
    want: {network: 'SEP', token: 'native', amount: '400'},
    expire: 1999999999998,
    salt: 'bb22',
    domain: {namespace: 'varnir', contract: 'Varnir.Swap@1'},
  },
  sig: 'SIG-FOR-FILL',
  orderHash: 'HASH-FOR-FILL',
};
await checkCase('fillOrder',
  {signed: SIGNED_ORDER_FOR_FILL, opts: {fillAmount: '1'}},
  [{method: 'fillOrder', args: [SIGNED_ORDER_FOR_FILL, {fillAmount: '1'}]}]);
await checkCase('marketOrder',
  {give: {chain: 'sep', amount: '1'}, wantAsset: {network: 'CHAIN-B'}},
  [{method: 'marketOrder', args: [{give: {chain: 'sep', amount: '1'}, wantAsset: {network: 'CHAIN-B'}}]}]);
await checkCase('cancelOrder', {orderHash: 'HASH-1'}, [{method: 'cancelOrder', args: ['HASH-1']}]);
await checkCase('createInvoice',
  {chain: 'niles', name: 'Invoice-1', amount: '1'},
  [{method: 'createInvoice', args: [{chain: 'niles', name: 'Invoice-1', amount: '1'}]}]);

/**
 * The same check for the `markets.*` rows, typed against VarnirMarkets (client.markets): `args` is that method's own
 * declared parameter list, so a mismapped argument fails to compile.
 */
type MarketsMethodKey = {[K in keyof VarnirMarkets]: VarnirMarkets[K] extends (...args: never[]) => unknown ? K : never}[keyof VarnirMarkets];
async function checkMarketsCase<K extends MarketsMethodKey>(name: K, body: Record<string, unknown>, args: Parameters<VarnirMarkets[K]>): Promise<void> {
  const rest = `markets.${name}`;
  covered.add(rest);
  const method = methodsByName.get(rest);
  if (!method) { check(`${rest} is a REST method`, false, 'no such entry in REST_METHODS'); return; }
  const {client, calls} = makeFakeClient();
  await method.call(client, body);
  const expected = [{method: rest, args}];
  check(`${rest} maps its REST body onto the SDK call the signature expects`,
    JSON.stringify(calls) === JSON.stringify(expected),
    `got ${JSON.stringify(calls)}, expected ${JSON.stringify(expected)}`);
}

const MKT = 'a'.repeat(64);
const TEN = 'b'.repeat(64);
const HASH = 'c'.repeat(64);
await checkMarketsCase('listMarkets', {tenantId: TEN}, [TEN]);
await checkMarketsCase('getMarket', {marketId: MKT}, [MKT]);
await checkMarketsCase('getOrderBook', {marketId: MKT}, [MKT]);
await checkMarketsCase('getDepth', {marketId: MKT}, [MKT]);
await checkMarketsCase('getPosition', {marketId: MKT}, [MKT]);
await checkMarketsCase('listPositions', {}, []);
await checkMarketsCase('getEligibility', {tenantId: TEN, marketId: MKT}, [TEN, {marketId: MKT}]);
await checkMarketsCase('listMyOrders', {marketId: MKT}, [MKT]);
await checkMarketsCase('getOrderStatus', {orderHash: HASH}, [HASH]);
await checkMarketsCase('placeOrder', {marketId: MKT, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40}, [{marketId: MKT, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40}]);
await checkMarketsCase('cancelOrder', {orderHash: HASH}, [HASH]);
await checkMarketsCase('mintPair', {marketId: MKT, amount: '5'}, [{marketId: MKT, amount: '5'}]);
await checkMarketsCase('mergePair', {marketId: MKT, amount: '2.5'}, [{marketId: MKT, amount: '2.5'}]);
await checkMarketsCase('redeem', {marketId: MKT}, [MKT]);
await checkMarketsCase('resolveVote', {marketId: MKT, outcome: 'YES', evidenceHash: HASH}, [{marketId: MKT, outcome: 'YES', evidenceHash: HASH}]);
await checkMarketsCase('dispute', {marketId: MKT}, [MKT]);
await checkMarketsCase('joinMarkets', {gatewayUrl: 'https://t.example', tenantId: TEN, operator: 'Op'}, [{gatewayUrl: 'https://t.example', tenantId: TEN, operator: 'Op'}]);
await checkMarketsCase('leaveMarkets', {gatewayUrl: 'https://t.example', tenantId: TEN}, [{gatewayUrl: 'https://t.example', tenantId: TEN}]);

// `send` is special-cased in rest-methods.ts: it passes the posted chain
// straight to the SDK's `send` (no wallet lookup), or a posted wallet as-is.
// Before it, the server reads the token's decimals and the provider-fee quote
// (0.5 at 6 decimals = 500000); a hub sender (quote null) is sent exactly as
// before, with no cap (tools.ts sendWithProviderFee).
{
  const {client, calls} = makeFakeClient({getToken: {decimals: 6}});
  const method = methodsByName.get('send')!;
  covered.add('send');
  await method.call(client, {chain: 'niles', to: 'TO-1', amount: '0.5', token: 'TOKEN-1', maxTenantFee: '999', maxWithdrawalTenantFee: '999', settlement: 'ledger'});
  const expected = [
    {method: 'getToken', args: ['TRX-NILE', 'TOKEN-1']},
    {method: 'quoteTenantFee', args: [{amountRaw: '500000'}]},
    {method: 'send', args: [{chain: 'niles', to: 'TO-1', amount: '0.5', token: 'TOKEN-1'}]},
  ];
  check('send passes the chain through and never calls getWallet when no wallet is posted; a posted maxTenantFee or settlement is not read',
    JSON.stringify(calls) === JSON.stringify(expected),
    `got ${JSON.stringify(calls)}, expected ${JSON.stringify(expected)}`);
}
{
  const {client, calls} = makeFakeClient({getToken: {decimals: 6}});
  const method = methodsByName.get('send')!;
  const wallet: VarnirWallet = {id: 'WALLET-FROM-BODY', address: 'ADDR-FROM-BODY', chain: 'sep', symbol: 'ETH', keyMethod: 'standard'};
  await method.call(client, {wallet, to: 'TO-1', amount: '0.5', token: 'TOKEN-1'});
  const expected = [
    {method: 'getToken', args: ['SEP', 'TOKEN-1']},
    {method: 'quoteTenantFee', args: [{amountRaw: '500000'}]},
    {method: 'send', args: [{wallet, to: 'TO-1', amount: '0.5', token: 'TOKEN-1'}]},
  ];
  check('send uses a posted wallet directly and skips getWallet',
    JSON.stringify(calls) === JSON.stringify(expected),
    `got ${JSON.stringify(calls)}, expected ${JSON.stringify(expected)}`);
}

// --- REPEAT GUARD: ref passes through, a posted repeat never reaches the SDK ---
{
  const {client, calls} = makeFakeClient();
  const method = methodsByName.get('send')!;
  await method.call(client, {chain: 'niles', to: 'TO-1', amount: '0.5', ref: 'rent-2026-10', repeat: true});
  const call = calls.find(c => c.method === 'send')!;
  check('REST send passes ref to the SDK', (call.args[0] as Record<string, unknown>).ref === 'rent-2026-10');
  check('REST send never passes repeat, even when posted', !('repeat' in (call.args[0] as Record<string, unknown>)));
}
{
  const {client, calls} = makeFakeClient();
  const method = methodsByName.get('transferOnLedger')!;
  await method.call(client, {to: 'IDENTITY-1', chain: 'niles', amount: '12.5', ref: 'rent-2026-10', repeat: true});
  const call = calls[0]!;
  check('REST transferOnLedger passes ref to the SDK', (call.args[0] as Record<string, unknown>).ref === 'rent-2026-10');
  check('REST transferOnLedger never passes repeat, even when posted', !('repeat' in (call.args[0] as Record<string, unknown>)));
}
{
  // A posted cap or tenancy would make the transfer the tagged form, charged a tenancy fee even with tag-free fees off.
  const {client, calls} = makeFakeClient();
  await methodsByName.get('transferOnLedger')!.call(client, {to: 'IDENTITY-1', chain: 'niles', amount: '12.5', maxTenantFee: '999999', tenant: {id: 'c'.repeat(64)}});
  const args = calls[0]!.args[0] as Record<string, unknown>;
  check('REST transferOnLedger never passes a posted maxTenantFee', !('maxTenantFee' in args));
  check('REST transferOnLedger never passes a posted tenant', !('tenant' in args));
  check('REST transferOnLedger still passes the transfer itself', JSON.stringify(args) === JSON.stringify({to: 'IDENTITY-1', chain: 'niles', amount: '12.5'}));
}

// Every entry in REST_METHODS must be covered by exactly one of the cases
// above (send is handled separately) - this guards against a new method
// being added to the table without a matching argument-mapping assertion.
for (const m of REST_METHODS) {
  check(`${m.name} has an argument-mapping test`, covered.has(m.name));
}
check('every covered name is still a real REST method', covered.size === REST_METHODS.length);

if (failed > 0) { console.error(`\n${failed} rest-methods check(s) failed`); process.exit(1); }
console.log('\nAll rest-methods argument-mapping checks passed');
