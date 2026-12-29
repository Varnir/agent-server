import {buildTools} from '../src/tools.js';
import {VarnirError} from '@varnir/chain-client';
import type {VarnirClient} from '@varnir/chain-client';

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}

const WALLET = {id: 'wallet-1', address: 'TXYZ', chain: 'niles'};

type CountedClient = VarnirClient & {__calls: Record<string, number>};

// Each fake carries its OWN call counter (not a shared/global one), so
// "never calls the SDK" can be asserted per-instance regardless of what
// earlier tests in this file already did.
function clientWith(over: Record<string, unknown>): CountedClient {
  const callCounts: Record<string, number> = {};
  const counted = <T>(name: string, impl: () => Promise<T>) => () => {
    callCounts[name] = (callCounts[name] ?? 0) + 1;
    return impl();
  };
  return {
    __calls: callCounts,
    getWallet: counted('getWallet', async () => WALLET),
    send: counted('send', async () => ({umid: 'UMID-SENT', wallet: WALLET})),
    transferOnLedger: counted('transferOnLedger', async () => ({umid: 'UMID-L2'})),
    createOrder: counted('createOrder', async () => ({orderHash: 'OH1', order: {}, sig: 'S'})),
    postOrder: counted('postOrder', async () => undefined),
    fillOrder: counted('fillOrder', async () => ({umid: 'UMID-FILL'})),
    marketOrder: counted('marketOrder', async () => ({umid: 'UMID-MKT', filled: 1})),
    cancelOrder: counted('cancelOrder', async () => ({umid: 'UMID-CANCEL'})),
    getOrderBook: counted('getOrderBook', async () => [{orderHash: 'OH1', sig: 'S', receivedAt: 1, order: {maker: 'other'}}]),
    listLedgerKeys: counted('listLedgerKeys', async () => []),
    getToken: counted('getToken', async () => null),
    // A hub sender (no tenancy) unless a test says otherwise: send quotes the provider fee before signing.
    quoteTenantFee: counted('quoteTenantFee', async () => null),
    ...over,
  } as unknown as CountedClient;
}

const ctxFor = (c: VarnirClient, mode: 'writes' | 'read-only' | 'refuse' = 'writes', reason = 'n/a') =>
  ({client: c, identity: 'identity-abc', network: 'TRX-NILE', publicKeyHex: 'PUBAGENT', mode, reason});
const toolsFor = (c: VarnirClient, mode: 'writes' | 'read-only' | 'refuse' = 'writes', reason = 'n/a') =>
  new Map(buildTools(ctxFor(c, mode, reason)).map(t => [t.name, t]));

// --- THE CO-SIGN TRAP (send) --------------------------------------------
// send() does NOT throw POLICY_COSIGN_REQUIRED. A send over the threshold
// SUCCEEDS, moves no money, and returns a `proposal`. If the tool reports that
// as sent, the assistant tells its user their funds are on the way when they
// are actually held. See the TypeScript SDK's src/errors.ts.
const held = clientWith({
  send: async () => ({umid: 'UMID-HELD', wallet: WALLET, proposal: {id: 'PROP1', amount: '5'}}),
});
const heldOut = await toolsFor(held).get('send')!.handler(
  {chain: 'niles', to: 'TRECIPIENT', amount: '5'},
) as Record<string, unknown>;
check('a co-sign-held send is NOT reported as sent', heldOut.status !== 'sent');
check('a co-sign-held send reports held status', heldOut.status === 'awaiting_cosign');
check('a co-sign-held send returns the proposal', heldOut.proposal !== undefined);
// The exact phrase, not just "not" and "moved" separately - "the money moved,
// do not worry" would satisfy the weaker check but is the opposite claim.
check('a co-sign-held send explains the money has not moved, in those exact words',
  String(heldOut.message).includes('NO MONEY HAS MOVED'));

const unheldClient = clientWith({});
const sent = await toolsFor(unheldClient).get('send')!.handler(
  {chain: 'niles', to: 'TRECIPIENT', amount: '1'},
) as Record<string, unknown>;
check('an unheld send reports sent', sent.status === 'sent');
check('an unheld send returns its umid', sent.umid === 'UMID-SENT');
check('an unheld send carries no proposal', sent.proposal === undefined);
// T1's positive control: every assertion above this line is a negation
// (!counter), which would pass vacuously if counted() stopped incrementing
// or a name drifted from its method - proving nothing. Assert the counter
// actually reached exactly 1 for a call that really happened.
check('the call counter actually counts - send reached exactly 1 for a real call', unheldClient.__calls.send === 1);
check('and getWallet was never called - send needs only a chain', !unheldClient.__calls.getWallet);

// --- THE CO-SIGN TRAP (transfer_on_ledger) -------------------------------
// T4: transfer_on_ledger had NO behavioural test at all before this pass -
// the one write tool with the unclosed trap was the one with no handler
// test. transferOnLedger() now mirrors send(): a treasury-gated transfer
// succeeds, moves no money, and comes back with `.proposal` set.
const heldLedger = clientWith({
  transferOnLedger: async () => ({umid: 'UMID-L2-HELD', proposal: {id: 'PROP2', amount: '5'}}),
});
const heldLedgerOut = await toolsFor(heldLedger).get('transfer_on_ledger')!.handler(
  {to: 'identity-recipient', chain: 'niles', amount: '5'},
) as Record<string, unknown>;
check('a co-sign-held transfer_on_ledger is NOT reported as ok', heldLedgerOut.status !== 'ok');
check('a co-sign-held transfer_on_ledger reports held status', heldLedgerOut.status === 'awaiting_cosign');
check('a co-sign-held transfer_on_ledger returns the proposal', heldLedgerOut.proposal !== undefined);
check('a co-sign-held transfer_on_ledger explains the money has not moved, in those exact words',
  String(heldLedgerOut.message).includes('NO MONEY HAS MOVED'));

const sentLedger = await toolsFor(clientWith({})).get('transfer_on_ledger')!.handler(
  {to: 'identity-recipient', chain: 'niles', amount: '1'},
) as Record<string, unknown>;
check('an unheld transfer_on_ledger reports ok', sentLedger.status === 'ok');
check('an unheld transfer_on_ledger returns its umid', sentLedger.umid === 'UMID-L2');
check('an unheld transfer_on_ledger carries no proposal', sentLedger.proposal === undefined);

// --- policy rejections on the throwing path (swaps DO throw) ------------
const refused = clientWith({
  createOrder: async () => { throw new VarnirError('POLICY_PER_TX_EXCEEDED', 'over per-tx ceiling'); },
});
const refusedOut = await toolsFor(refused).get('create_order')!.handler(
  {give: {chain: 'niles', amount: '1'}, want: {chain: 'sep', amount: '2'}, expireMs: Date.now() + 60000},
) as Record<string, unknown>;
check('a refused order reports an error status', refusedOut.status === 'error');
check('a refused order preserves the policy code', (refusedOut.error as Record<string, unknown>).code === 'POLICY_PER_TX_EXCEEDED');
check('a refused order is flagged as a policy failure', (refusedOut.error as Record<string, unknown>).policy === true);

// --- no node answered: unknown for a write, retryable for a read ---------
const deaf = clientWith({
  marketOrder: async () => { throw new VarnirError('NODE_UNREACHABLE', 'no node answered'); },
  listTokens: async () => { throw new VarnirError('NODE_UNREACHABLE', 'no node answered'); },
});
const deafWrite = ((await toolsFor(deaf).get('market_order')!.handler(
  {give: {chain: 'niles', amount: '1'}, wantAsset: {network: 'sep'}},
)) as {error: Record<string, unknown>}).error;
check('a write no node answered is OUTCOME_UNKNOWN, not retryable', deafWrite.code === 'OUTCOME_UNKNOWN' && deafWrite.retryable === false, JSON.stringify(deafWrite));
const deafRead = ((await toolsFor(deaf).get('list_tokens')!.handler({})) as {error: Record<string, unknown>}).error;
check('a read no node answered stays NODE_UNREACHABLE, retryable', deafRead.code === 'NODE_UNREACHABLE' && deafRead.retryable === true, JSON.stringify(deafRead));

// --- read-only mode withholds writes -----------------------------------
// A DISTINCTIVE reason (one of classifyKey's four real read-only causes,
// not the owner-key/no-policy one this key layer used to guess at) - proves
// ctx.reason is actually threaded through and reported, not that some
// generic fallback text happens to satisfy a weak substring check.
const READONLY_ROLE_REASON =
  'This key is a read-only key by ledger design - it carries a 9000 stake that gates read-only access, and the money contracts refuse it write access regardless of any spend policy.';
const roClient = clientWith({});
const ro = toolsFor(roClient, 'read-only', READONLY_ROLE_REASON);
const roOut = await ro.get('send')!.handler({chain: 'niles', to: 'T', amount: '1'}) as Record<string, unknown>;
check('read-only mode refuses a write tool', roOut.status === 'error');
check('read-only refusal explains why', String((roOut.error as Record<string, unknown>).message).toLowerCase().includes('read-only'));
check("read-only refusal reports THIS key's actual classifyKey reason (M1), not a guessed-among-four one",
  String((roOut.error as Record<string, unknown>).message).includes(READONLY_ROLE_REASON));
const roCancelOut = await ro.get('cancel_order')!.handler({orderHash: 'OH1'}) as Record<string, unknown>;
check('read-only mode never calls the SDK (reports error)', roCancelOut.status === 'error');
check('read-only mode never calls the SDK (send/getWallet never invoked)', !roClient.__calls.getWallet && !roClient.__calls.send);
check('read-only mode never calls the SDK (cancelOrder never invoked)', !roClient.__calls.cancelOrder);

// --- refuse mode gets its OWN accurate message, not read-only's wording (M1) ---
const REFUSE_ROLE_REASON =
  'This key is not attached to VARNIR_IDENTITY on the ledger. Check that VARNIR_PRIVATE_KEY and VARNIR_IDENTITY belong together, and that the key has not been revoked.';
const refuseClient = clientWith({});
const refuseTools = toolsFor(refuseClient, 'refuse', REFUSE_ROLE_REASON);
const refuseOut = await refuseTools.get('send')!.handler({chain: 'niles', to: 'T', amount: '1'}) as Record<string, unknown>;
check('refuse mode refuses a write tool', refuseOut.status === 'error');
const refuseMessage = String((refuseOut.error as Record<string, unknown>).message);
const readOnlyMessage = String((roOut.error as Record<string, unknown>).message);
check("refuse mode's message differs from read-only's - they are not the same failure", refuseMessage !== readOnlyMessage);
check("refuse mode's message does not repeat read-only's own reasoning (owner key / no spend policy)",
  !refuseMessage.toLowerCase().includes('owner') && !refuseMessage.toLowerCase().includes('spend policy'));
check("refuse mode's message says the key is not attached to the identity", refuseMessage.toLowerCase().includes('not attached'));
check("refuse mode reports THIS key's actual classifyKey reason (M1)", refuseMessage.includes(REFUSE_ROLE_REASON));
check('refuse mode never calls the SDK', !refuseClient.__calls.send && !refuseClient.__calls.getWallet);

// --- fill_order resolves the order from the book ------------------------
const fillOut = await toolsFor(clientWith({})).get('fill_order')!.handler({orderHash: 'OH1'}) as Record<string, unknown>;
check('fill_order fills by hash from the book', fillOut.status === 'ok' && fillOut.umid === 'UMID-FILL');
const missingFill = await toolsFor(clientWith({getOrderBook: async () => []})).get('fill_order')!.handler({orderHash: 'NOPE'}) as Record<string, unknown>;
check('fill_order reports a missing order as NOT_FOUND', (missingFill.error as Record<string, unknown>).code === 'NOT_FOUND');

// --- T6: market_order handler tests - the absence of one is why I1/I2 went unnoticed ---
// Full fill: unfilledGive '0' -> status 'ok'. give=niles native (6 decimals), want=sep native (18 decimals).
const marketFull = clientWith({
  marketOrder: async () => ({fills: [{umid: 'UMID-MKT', orderHash: 'OH1'}], spentGive: '1000000', receivedWant: '500000000000000000', unfilledGive: '0'}),
});
const marketFullOut = await toolsFor(marketFull).get('market_order')!.handler(
  {give: {chain: 'niles', amount: '1'}, wantAsset: {network: 'sep'}},
) as Record<string, unknown>;
check('market_order full fill reports status ok', marketFullOut.status === 'ok');
check('market_order full fill converts the give leg to human decimals (1 TRX, 6 decimals)',
  (marketFullOut.give as Record<string, unknown>).amount === '1');
check('market_order full fill converts the want leg to human decimals (0.5 ETH, 18 decimals)',
  (marketFullOut.want as Record<string, unknown>).amount === '0.5');
check('market_order full fill does not report a bare unlabeled raw integer',
  (marketFullOut.give as Record<string, unknown>).raw === '1000000' && (marketFullOut.give as Record<string, unknown>).decimals === 6);

// Partial fill: unfilledGive nonzero -> status must be visibly different from a full fill.
const marketPartial = clientWith({
  marketOrder: async () => ({fills: [{umid: 'UMID-MKT', orderHash: 'OH1'}], spentGive: '500000', receivedWant: '250000000000000000', unfilledGive: '500000'}),
});
const marketPartialOut = await toolsFor(marketPartial).get('market_order')!.handler(
  {give: {chain: 'niles', amount: '1'}, wantAsset: {network: 'sep'}},
) as Record<string, unknown>;
check('market_order partial fill is NOT reported as the same status as a full fill', marketPartialOut.status !== marketFullOut.status);
check('market_order partial fill reports status partial', marketPartialOut.status === 'partial');
check('market_order partial fill reports the unfilled remainder in human decimals (0.5 TRX)',
  (marketPartialOut.unfilledGive as Record<string, unknown>).amount === '0.5');

// Defensive-only branch: VarnirClient.marketOrder has NO return path that
// actually produces an empty `fills` array today - every zero-fill case
// (no crossing liquidity, raced out, unsigned, dust-indivisible) THROWS
// instead (orders.test.ts pins all four), which the tool reports as
// `status: 'error'`, not `'unfilled'`. This test exercises tools.ts's
// defence-in-depth branch against a FAKE client that returns the shape
// MarketOrderResult's own type comment allows ("0 or 1 entries") but the
// real SDK cannot currently produce - it does not claim a real zero fill
// ever reaches this branch.
const marketZero = clientWith({
  marketOrder: async () => ({fills: [], spentGive: '0', receivedWant: '0', unfilledGive: '1000000'}),
});
const marketZeroOut = await toolsFor(marketZero).get('market_order')!.handler(
  {give: {chain: 'niles', amount: '1'}, wantAsset: {network: 'sep'}},
) as Record<string, unknown>;
check('market_order\'s defensive empty-fills branch is NOT reported as ok', marketZeroOut.status !== 'ok');
check('market_order\'s defensive empty-fills branch reports status unfilled', marketZeroOut.status === 'unfilled');

// The REAL zero-fill case: marketOrder() throws, and the tool must report an
// error - not the fiction of a routine no-op status.
const marketNoLiquidity = clientWith({
  marketOrder: async () => { throw new Error('No crossing liquidity available: no resting order gives SEP/#native for TRX-NILE/#native.'); },
});
const marketNoLiquidityOut = await toolsFor(marketNoLiquidity).get('market_order')!.handler(
  {give: {chain: 'niles', amount: '1'}, wantAsset: {network: 'sep'}},
) as Record<string, unknown>;
check('a real zero-fill (no crossing liquidity) is reported as an error, not a completed no-op', marketNoLiquidityOut.status === 'error');

// Unknown token: decimals cannot be resolved - raw integer must still be present,
// but must NOT be presented as a bare unlabeled human amount.
const marketUnknownToken = clientWith({
  marketOrder: async () => ({fills: [{umid: 'UMID-MKT', orderHash: 'OH1'}], spentGive: '1000000', receivedWant: '2000000', unfilledGive: '0'}),
  getToken: async () => null,
});
const marketUnknownOut = await toolsFor(marketUnknownToken).get('market_order')!.handler(
  {give: {chain: 'niles', token: '0xUNKNOWN', amount: '1'}, wantAsset: {network: 'sep', token: '0xALSOUNKNOWN'}},
) as Record<string, unknown>;
check('market_order with an unresolvable token reports decimals: null', (marketUnknownOut.give as Record<string, unknown>).decimals === null);
check('market_order with an unresolvable token reports amount: null, not a misleading raw number', (marketUnknownOut.give as Record<string, unknown>).amount === null);
check('market_order with an unresolvable token still carries the raw integer', (marketUnknownOut.give as Record<string, unknown>).raw === '1000000');

// --- I6/I7: money amounts are string-only, and validation is wired into every tool ---
const numberAmountOut = await toolsFor(clientWith({})).get('send')!.handler(
  {chain: 'niles', to: 'T', amount: 5},
) as Record<string, unknown>;
check('a JS-number amount is rejected by validation, not silently accepted', numberAmountOut.status === 'error');
check('a JS-number amount is rejected as VALIDATION, not passed to the SDK and failed some other way',
  (numberAmountOut.error as Record<string, unknown>).code === 'VALIDATION');

// --- REPEAT GUARD: ref passes through, repeat never does -----------------
const seen: any[] = [];
const refClient = clientWith({
  send: async (o: any) => { seen.push(o); return {umid: 'UMID-REF'}; },
  transferOnLedger: async (o: any) => { seen.push(o); return {umid: 'UMID-REF'}; },
});
const refTools = toolsFor(refClient);
await refTools.get('send')!.handler({chain: 'niles', to: 'T', amount: '1', ref: 'rent-2026-10', repeat: true});
await refTools.get('transfer_on_ledger')!.handler({chain: 'niles', to: 'a'.repeat(64), amount: '1', ref: 'rent-2026-10', repeat: true});
check('send passes ref to the SDK', seen[0].ref === 'rent-2026-10');
check('send never passes repeat, even when posted', !('repeat' in seen[0]));
check('transfer_on_ledger passes ref', seen[1].ref === 'rent-2026-10');
check('transfer_on_ledger never passes repeat', !('repeat' in seen[1]));
for (const name of ['send', 'transfer_on_ledger']) {
  const shape = refTools.get(name)!.inputSchema;
  check(`${name} schema has ref and no repeat`, 'ref' in shape && !('repeat' in shape));
  check(`${name} schema has no maxTenantFee, tenant or settlement`, !('maxTenantFee' in shape) && !('tenant' in shape) && !('settlement' in shape));
}
// A posted cap or tenancy never reaches the SDK: a capped or tenancy-named transfer is the tagged form, charged even
// before the tag-free switch-on.
seen.length = 0;
await refTools.get('transfer_on_ledger')!.handler({chain: 'niles', to: 'a'.repeat(64), amount: '1', maxTenantFee: '999999', tenant: {id: 'c'.repeat(64)}, settlement: 'l1'});
check('transfer_on_ledger never passes a posted maxTenantFee, tenant or settlement',
  seen.length === 1 && !('maxTenantFee' in seen[0]) && !('tenant' in seen[0]) && !('settlement' in seen[0]));

// --- create_invoice: the ledger invoice's options reach the SDK as given ----
let invoiceArgs: Record<string, unknown> | null = null;
const invoicing = clientWith({
  createInvoice: async (o: Record<string, unknown>) => {
    invoiceArgs = o;
    return {id: 'INV1', path: '/pay/INV1', url: 'https://x/pay/INV1', wallets: [WALLET], address: 'addr', rawAmount: '100000000', amountAdjusted: false};
  },
});
const invoiceOut = await toolsFor(invoicing).get('create_invoice')!.handler(
  {name: 'Order 7', amount: '100', currency: 'USDT', chain: 'niles', onAmountTaken: 'nextFree', fixedExpireAt: 1_800_000_000_000},
) as Record<string, unknown>;
const passed = invoiceArgs as Record<string, unknown> | null;
check('create_invoice passes the ledger options through',
  passed?.chain === 'niles' && passed?.currency === 'USDT' && passed?.onAmountTaken === 'nextFree' && passed?.fixedExpireAt === 1_800_000_000_000 && passed?.name === 'Order 7');
check('create_invoice no longer offers the scanner-only wallets / newWallets form', !('wallets' in passed!) && !('newWallets' in passed!));
const invoiceTool = toolsFor(invoicing).get('create_invoice')!;
const modeSchema = (invoiceTool.inputSchema as Record<string, {safeParse: (v: unknown) => {success: boolean}}>).onAmountTaken!;
check("create_invoice's onAmountTaken is 'refuse' or 'nextFree' only", modeSchema.safeParse('pick').success === false && modeSchema.safeParse('nextFree').success === true);
check('create_invoice says a scoped agent key cannot create a ledger invoice', /owner key/.test(invoiceTool.description) && /NOT_OWNER/.test(invoiceTool.description));
check('create_invoice returns the pay page and the wallet', invoiceOut.status === 'ok' && invoiceOut.url === 'https://x/pay/INV1' && Array.isArray(invoiceOut.wallets));
const readOnlyInvoice = await toolsFor(invoicing, 'read-only', 'no policy').get('create_invoice')!.handler(
  {name: 'x', amount: '1', chain: 'niles'},
) as Record<string, unknown>;
check('create_invoice is withheld in read-only mode', readOnlyInvoice.status !== 'ok');

if (failed > 0) { console.error(`\n${failed} write-tool check(s) failed`); process.exit(1); }
console.log('\nAll write-tool checks passed');
