/**
 * The prediction-market tools (src/markets-tools.ts) and their spend check (guard.ts marketSpendRefusal), against a
 * fake client. Nothing here reaches a network: every write is exercised only against fakes.
 */
import {buildTools, buildServerInstructions, type ToolContext} from '../src/tools.js';
import {LIST_READ_CONCURRENCY, mapPool, POSITIONS_MAX} from '../src/markets-tools.js';
import {marketSpendRefusal} from '../src/guard.js';
import {toToolFailure} from '../src/tool-error.js';
import {z} from 'zod';
import {VarnirError, LedgerRejection} from '@varnir/chain-client';
import type {VarnirClient, VarnirMarket, SpendPolicy} from '@varnir/chain-client';

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}

const MARKET = 'a'.repeat(64);
const TENANT = 'b'.repeat(64);
const TOKEN = '0x' + 'c'.repeat(40);
const NOW = Date.UTC(2026, 10, 14);
const CLOSE = NOW + 86_400_000;

function market(over: Partial<VarnirMarket> = {}): VarnirMarket {
  return {
    marketId: MARKET, tenantId: TENANT, question: 'Will it rain in Lisbon on 2026-11-20?', rules: 'Per the IPMA daily record.',
    closeAt: CLOSE, resolveBy: CLOSE + 86_400_000, createdAt: NOW - 1000,
    collateral: {network: 'ETH-SEP', token: TOKEN, decimals: 6},
    caps: {minOrder: '1000000', maxOrder: '100000000', maxPerUser: null, maxCollateral: null},
    allowJ: [],
    resolution: {kind: 'set', resolvers: ['d'.repeat(64)], threshold: 1, reporter: null, votes: [], proposal: null, dispute: null, ruling: null, bond: null, disputeBond: null, disputeWindowMs: 0},
    finality: {state: 'open', outcome: null, phase: null},
    confirmed: true, tradeBlock: null, tenantRead: true, fillFeeBps: 200, pausedAt: null, locked: null, supply: null, settled: null, createdBy: TENANT,
    ...over,
  };
}

type Calls = Record<string, unknown[][]>;
interface Fake {client: VarnirClient; calls: Calls}

/** A fake client whose markets namespace records every call. `keys` is what listLedgerKeys returns. */
function fake(opts: {market?: VarnirMarket | null; keys?: unknown[]; markets?: Record<string, (...a: unknown[]) => Promise<unknown>>} = {}): Fake {
  const calls: Calls = {};
  const rec = (name: string, impl: (...a: unknown[]) => Promise<unknown>) => (...a: unknown[]) => {
    (calls[name] ??= []).push(a);
    return impl(...a);
  };
  const m = opts.market === undefined ? market() : opts.market;
  const ns: Record<string, (...a: unknown[]) => Promise<unknown>> = {
    getMarket: async () => m,
    listMarkets: async (tenantId) => ({tenantId, markets: m ? [m] : [], unreadable: []}),
    getDepth: async () => ({marketId: MARKET, bids: [{yesPrice: 40, shares: '5000000', orders: 2}], asks: [{yesPrice: 45, shares: '3000000', orders: 1}], bestBid: 40, bestAsk: 45}),
    getPosition: async () => ({marketId: MARKET, identity: 'identity-abc', yes: '2500000', no: '0', collateralBalance: '10000000'}),
    listPositions: async () => [{marketId: MARKET, identity: 'identity-abc', yes: '2500000', no: '100', collateralBalance: null}],
    getEligibility: async () => ({tenantId: TENANT, identity: 'identity-abc', record: null, tradeRefusal: 'Markets - The user holds no eligibility record of this tenant'}),
    listMyOrders: async () => [{
      order: {maker: 'identity-abc', give: {network: 'ETH-SEP', token: TOKEN, amount: '4000000'}, want: {network: 'market', token: `${MARKET}.yes`, amount: '10000000'}, expire: CLOSE, salt: '01', domain: {namespace: 'varnir', contract: 'e'.repeat(64)}, fee: {tenant: TENANT, maxBps: 200}},
      orderHash: 'f'.repeat(64), sig: 's', receivedAt: 1, remainingShares: '6000000', yesPrice: 40, direction: 'bid', kind: 'market',
    }],
    getOrderStatus: async () => ({state: 'resting', filledShares: '4000000'}),
    signOrder: async () => ({order: {}, sig: 's', orderHash: '1'.repeat(64)}),
    postOrder: async () => ({acceptedBy: 3}),
    cancelOrder: async (h) => ({umid: 'UMID-CANCEL', orderHash: h}),
    mintPair: async () => ({umid: 'UMID-MINT'}),
    mergePair: async () => ({umid: 'UMID-MERGE'}),
    redeem: async () => ({umid: 'UMID-REDEEM'}),
    resolveVote: async () => ({umid: 'UMID-VOTE'}),
    dispute: async () => ({umid: 'UMID-DISPUTE'}),
    joinMarkets: async () => ({status: 'pending'}),
    leaveMarkets: async () => ({status: 'left'}),
    ...opts.markets,
  };
  const markets = Object.fromEntries(Object.entries(ns).map(([k, f]) => [k, rec(k, f)]));
  const client = {
    markets,
    cancelOrder: rec('cancelOrder', async () => ({umid: 'UMID-SWAP-CANCEL'})),
    getToken: rec('getToken', async () => ({network: 'ETH-SEP', address: TOKEN, symbol: 'USDT', decimals: 6, chargeable: true, enabled: true})),
    listLedgerKeys: rec('listLedgerKeys', async () => opts.keys ?? [{publicKey: 'PUBAGENT', policy: null}]),
  } as unknown as VarnirClient;
  return {client, calls};
}

const ctx = (client: VarnirClient, over: Partial<ToolContext> = {}): ToolContext => ({
  // allowUnscopedKey: the default fake key has no policy, which only an opted-in operator may write with.
  client, identity: 'identity-abc', network: 'testnet', publicKeyHex: 'PUBAGENT', mode: 'writes', reason: 'n/a', allowUnscopedKey: true, ...over,
});
const toolsOf = (client: VarnirClient, over: Partial<ToolContext> = {}) => new Map(buildTools(ctx(client, over)).map(t => [t.name, t]));
const run = async (f: Fake, name: string, args: Record<string, unknown>, over: Partial<ToolContext> = {}) =>
  (await toolsOf(f.client, over).get(name)!.handler(args)) as Record<string, any>;
const ORDER = {marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40, maxFeeBps: 200};
const keyWith = (policy: SpendPolicy) => [{publicKey: 'PUBAGENT', policy}];

// ---------- registration and annotations ----------
const READS = ['markets_list', 'market_get', 'market_book', 'market_positions', 'market_eligibility', 'market_my_orders', 'order_status', 'market_order_preview'];
const WRITES = ['market_order_place', 'market_order_cancel', 'market_mint', 'market_merge', 'market_redeem'];
const OPT_IN = ['market_resolve_vote', 'market_dispute', 'markets_join', 'markets_leave'];
{
  const byName = toolsOf(fake().client);
  for (const n of READS) check(`${n} is registered as a read (readOnlyHint)`, byName.get(n)?.write === false);
  for (const n of WRITES) check(`${n} is registered as a write`, byName.get(n)?.write === true);
  for (const n of OPT_IN) check(`${n} is absent by default`, !byName.has(n));
  const enabled = toolsOf(fake().client, {marketsOptInTools: true});
  for (const n of OPT_IN) check(`${n} is present, as a write, when VARNIR_MARKETS_OPT_IN_TOOLS is on`, enabled.get(n)?.write === true);
  const all = [...enabled.values()];
  check('no tool takes a private key, secret or seed as an argument',
    all.every(t => Object.keys(t.inputSchema).every(k => !/private|secret|seed|mnemonic|phrase|^key$/i.test(k))));
  const marketTools = all.filter(t => [...READS, ...WRITES, ...OPT_IN].includes(t.name));
  check('no market tool description claims advice or a guaranteed outcome',
    marketTools.every(t => !/guaranteed (win|profit|return)|we recommend|you should buy|sure thing/i.test(t.description)));
  for (const n of ['markets_list', 'market_get', 'market_order_place', 'market_order_preview']) {
    const d = enabled.get(n)!.description;
    check(`${n} says markets are testnet play money on testnet`, /TESTNET/.test(d) && /play money/.test(d));
    check(`${n} says the outcome is decided by the market's resolvers and is not advice`, /decided by its own resolvers/.test(d) && /Nothing here is advice/.test(d));
  }
  const mainnet = toolsOf(fake().client, {network: 'production'}).get('market_get')!.description;
  check('off testnet, no play-money claim is made', !/play money/.test(mainnet));
}

// ---------- instructions ----------
{
  const text = buildServerInstructions(ctx(fake().client));
  check('instructions list the market reads as safe', /markets_list, market_get, market_book/.test(text));
  check('instructions say testnet markets are play money', /play money/.test(text));
  check('instructions say resolvers decide, not the assistant, and never as advice', /decided by its own resolvers/.test(text) && /never\s+present a trade as advice/.test(text));
  check('instructions say a policy-scoped key cannot trade markets in v1', /refuses any key that carries\s+a spending policy/.test(text));
}

// ---------- schema / validation, before any SDK call ----------
for (const [label, args] of [
  ['price 0', {...ORDER, priceCents: 0}],
  ['price 100', {...ORDER, priceCents: 100}],
  ['a fractional price', {...ORDER, priceCents: 40.5}],
  ['shares as a JS number', {...ORDER, shares: 10}],
  ['shares in exponent form', {...ORDER, shares: '1e3'}],
  ['a side that is not buy/sell', {...ORDER, side: 'short'}],
  ['a marketId that is not 64-hex', {...ORDER, marketId: 'xyz'}],
  ['a private key smuggled in as an extra field', {...ORDER, privateKeyHex: '00'.repeat(32)}],
] as const) {
  const f = fake();
  const out = await run(f, 'market_order_place', args as Record<string, unknown>);
  if (label.startsWith('a private key')) {
    // What the handler receives is guarded()'s z.object(inputSchema) parse of the arguments: unknown keys are stripped.
    const tool = toolsOf(f.client).get('market_order_place')!;
    const parsed = z.object(tool.inputSchema).safeParse(args);
    check('the handler receives the arguments without privateKeyHex (zod strips it)', parsed.success && !('privateKeyHex' in parsed.data) && parsed.data.marketId === MARKET);
    check('and the order still went through on the stripped arguments', out.status === 'posted', JSON.stringify(out));
    continue;
  }
  check(`${label} is refused with VALIDATION`, out.status === 'error' && out.error.code === 'VALIDATION', JSON.stringify(out));
  check(`${label}: the market was never read and nothing signed`, !f.calls.getMarket && !f.calls.signOrder);
}
{
  const f = fake();
  const below = await run(f, 'market_order_place', {...ORDER, shares: '0.5'});
  check('shares below the market minimum are refused in plain units', below.error?.code === 'VALIDATION' && /below this market's minimum of 1/.test(below.error.message), JSON.stringify(below));
  const above = await run(f, 'market_order_place', {...ORDER, shares: '101'});
  check('shares above the market maximum per order are refused', above.error?.code === 'VALIDATION' && /maximum per order of 100/.test(above.error.message), JSON.stringify(above));
  const step = await run(f, 'market_order_place', {...ORDER, shares: '1.00005'});
  check('shares off the 100-raw-unit step are refused', step.error?.code === 'VALIDATION' && /multiple of 0.0001/.test(step.error.message), JSON.stringify(step));
  check('none of them signed', !f.calls.signOrder);
}

// ---------- read-only mode ----------
{
  const f = fake();
  for (const n of WRITES) {
    const out = await run(f, n, {orderHash: 'f'.repeat(64), amount: '1', ...ORDER}, {mode: 'read-only'});
    check(`${n} is refused READ_ONLY when the guard degraded`, out.error?.code === 'READ_ONLY');
  }
  check('read-only mode reached no SDK method', Object.keys(f.calls).length === 0, Object.keys(f.calls).join());
}

// ---------- market state: do not trade ----------
for (const [label, m, code] of [
  ['a closed market', market({finality: {state: 'closed', outcome: null, phase: null}}), 'MARKET_NOT_OPEN'],
  ['a final market', market({finality: {state: 'final', outcome: 'YES', phase: 'voted'}}), 'MARKET_NOT_OPEN'],
  ['a paused market (tradeBlock)', market({tradeBlock: 'Markets - this market is paused'}), 'MARKET_NOT_OPEN'],
  ['a status read from one node (confirmed: false)', market({confirmed: false}), 'MARKET_UNCONFIRMED'],
  ['an unread tenant', market({tenantRead: false, fillFeeBps: null}), 'MARKET_UNCONFIRMED'],
] as const) {
  const f = fake({market: m});
  const out = await run(f, 'market_order_place', ORDER);
  check(`${label}: market_order_place refuses with ${code}`, out.error?.code === code, JSON.stringify(out));
  check(`${label}: nothing signed`, !f.calls.signOrder);
  const mint = await run(f, 'market_mint', {marketId: MARKET, amount: '5'});
  check(`${label}: market_mint refuses with ${code}`, mint.error?.code === code, JSON.stringify(mint));
  check(`${label}: no mint`, !f.calls.mintPair);
}
{
  const f = fake({market: null});
  const out = await run(f, 'market_order_place', ORDER);
  check('an id that is not a market is NOT_FOUND, nothing signed', out.error?.code === 'NOT_FOUND' && !f.calls.signOrder);
}
{
  const f = fake({markets: {getMarket: async () => { throw new VarnirError('NODE_UNREACHABLE', `Could not read stream ${MARKET} from the ledger: timeout`); }}});
  const out = await run(f, 'market_order_place', ORDER);
  check('a market read error stops the order (NODE_UNREACHABLE, retryable)', out.error?.code === 'NODE_UNREACHABLE' && out.error.retryable === true && !f.calls.signOrder, JSON.stringify(out));
}

// ---------- the confirmation summary ----------
{
  const f = fake();
  const out = await run(f, 'market_order_place', ORDER);
  check('an allowed order is posted', out.status === 'posted', JSON.stringify(out));
  check('it returns the ids to follow up: orderHash and marketId', out.orderHash === '1'.repeat(64) && out.marketId === MARKET);
  const s = out.summary;
  check('summary: question and close time', s.question === market().question && s.closeAt === new Date(CLOSE).toISOString());
  check('summary: side, outcome, shares, price in cents', s.side === 'buy' && s.outcome === 'YES' && s.shares === '10' && s.priceCents === 40);
  check('summary: cost of 10 shares at 40 cents is 4', s.cost === '4', String(s.cost));
  check('summary: a buy pays at most 200 bps of its own leg 4 = 0.08 in fee', s.feeCapBps === 200 && s.maxFee === '0.08', `${s.feeCapBps} ${s.maxFee}`);
  check('summary: worst-case cost is cost + max fee = 4.08', s.worstCaseCost === '4.08', String(s.worstCaseCost));
  check('summary: collateral labelled through the token registry', s.collateral === 'USDT on ETH-SEP', String(s.collateral));
  const placed = f.calls.signOrder![0]![0] as Record<string, unknown>;
  check('the signed fee cap is the maxFeeBps passed (the previewed one)', placed.maxFeeBps === 200);
  check('signed once, then posted once, as two steps', f.calls.signOrder!.length === 1 && f.calls.postOrder!.length === 1 && (f.calls.postOrder![0]![0] as {orderHash: string}).orderHash === '1'.repeat(64));
  check('the SDK gets the human share string and the cents', placed.shares === '10' && placed.priceCents === 40 && placed.side === 'buy' && placed.outcome === 'yes');

  const sell = await run(fake(), 'market_order_preview', {...ORDER, side: 'sell'});
  check('a sell pays no collateral: worst-case cost 0, proceeds 4 at its own price', sell.summary.worstCaseCost === '0' && sell.summary.proceeds === '4', JSON.stringify(sell.summary));
  check('a sell receives at least proceeds less the fee on its own leg (4 - 0.08 = 3.92)', sell.summary.minReceiveAfterFees === '3.92', String(sell.summary.minReceiveAfterFees));
  check('a sell\'s fee can reach 200 bps of 99 cents a share (0.198), not just of its own leg', sell.summary.maxFee === '0.198', String(sell.summary.maxFee));

  // The review's example: a 1 cent YES seller (taker B) meets a NO sell maker at 1 cent (a merge fill). runMatch:
  // usdtA = s * 1 / 100, usdtB = s - usdtA, fee = floor(usdtB * bps / 10000), B receives usdtB - fee.
  const penny = await run(fake(), 'market_order_preview', {...ORDER, side: 'sell', priceCents: 1});
  const s6 = BigInt(10_000_000);
  const usdtB = s6 - (s6 * BigInt(1)) / BigInt(100);
  const feeB = (usdtB * BigInt(200)) / BigInt(10000);
  const toRaw = (x: string) => BigInt(Math.round(Number(x) * 1e6));
  check('1c seller vs 1c NO sell maker: the real fee (0.198) is within maxFee', feeB <= toRaw(penny.summary.maxFee), `${feeB} vs ${penny.summary.maxFee}`);
  check('1c seller vs 1c NO sell maker: the old "fee cap at own price" (0.002) would have understated it', toRaw(penny.summary.minReceiveAfterFees) === BigInt(98_000) && feeB > BigInt(2000));
  check('1c seller vs 1c NO sell maker: what it receives (9.702) is at least minReceiveAfterFees (0.098)', usdtB - feeB >= toRaw(penny.summary.minReceiveAfterFees));
  // And a transfer fill against a 99 cent YES bid: usdtB = usdtA = 9.9, the same bound.
  check('a transfer fill at a 99 cent bid stays within maxFee too', (((s6 * BigInt(99)) / BigInt(100)) * BigInt(200)) / BigInt(10000) <= toRaw(penny.summary.maxFee));

  const noFee = await run(fake(), 'market_order_preview', {marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40});
  check('preview without maxFeeBps returns the tenant rate as feeCapBps, at top level', noFee.feeCapBps === 200 && noFee.summary.feeCapBps === 200);
  const nf = fake();
  const missing = await run(nf, 'market_order_place', {marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40});
  check('place without maxFeeBps is refused, telling the assistant to pass the previewed feeCapBps', missing.error?.code === 'VALIDATION' && /feeCapBps/.test(missing.error.message) && !nf.calls.signOrder && !nf.calls.getMarket, JSON.stringify(missing));
  const pf = fake();
  const preview = await run(pf, 'market_order_preview', {...ORDER, maxFeeBps: 50});
  check('preview honours a lower maxFeeBps (50 bps of 4 = 0.02)', preview.summary.maxFee === '0.02' && preview.summary.worstCaseCost === '4.02' && preview.feeCapBps === 50);
  check('preview says it would place', preview.wouldPlace === true && preview.refusal === null);
  check('preview signs nothing', !pf.calls.signOrder);

  const kf = fake();
  (kf.client as unknown as {listLedgerKeys: () => Promise<never>}).listLedgerKeys = async () => { throw new VarnirError('NOT_FOUND', 'authorities could not be read'); };
  const noKeys = await run(kf, 'market_order_preview', ORDER);
  check('preview with unreadable keys still shows the summary, and says it would not place', noKeys.status === 'ok' && noKeys.summary.worstCaseCost === '4.08' && noKeys.wouldPlace === false && noKeys.refusal.code === 'NOT_FOUND');
  const noKeysPlace = await run(kf, 'market_order_place', ORDER);
  check('place with unreadable keys refuses and signs nothing', noKeysPlace.error?.code === 'NOT_FOUND' && !kf.calls.signOrder);
}

// ---------- guard decisions: the spending policy ----------
const ASSET = `ETH-SEP:${TOKEN}`;
for (const [label, keys, code] of [
  ['key not found on the ledger', [{publicKey: 'SOMEONE-ELSE', policy: null}], 'POLICY_UNKNOWN'],
  ['collateral not on the asset allowlist', keyWith({version: 1, assetsAllowlisted: true, rules: {'TRX-NILE:#native': {perTxMax: '1'}}}), 'POLICY_ASSET_DENIED'],
  ['market not on the recipient allowlist', keyWith({version: 1, recipients: ['someone']}), 'POLICY_RECIPIENT_DENIED'],
  ['worst case over the per-transaction cap', keyWith({version: 1, rules: {[ASSET]: {perTxMax: '4079999'}}}), 'POLICY_PER_TX_EXCEEDED'],
  ['worst case over the co-sign threshold', keyWith({version: 1, rules: {[ASSET]: {perTxMax: '9000000', coSignOver: '4000000'}}}), 'POLICY_COSIGN_REQUIRED'],
  ['worst case over the deprecated global co-sign threshold', keyWith({version: 1, coSignOver: '1'}), 'POLICY_COSIGN_REQUIRED'],
  ['inside every limit: Varnir.Markets v1 still refuses a policy key', keyWith({version: 1, assetsAllowlisted: true, rules: {[ASSET.toUpperCase()]: {perTxMax: '4080000', coSignOver: '-1'}}}), 'MARKETS_POLICY_KEY'],
] as const) {
  const f = fake({keys: keys as unknown[]});
  const out = await run(f, 'market_order_place', ORDER);
  check(`${label}: refused ${code}`, out.status === 'error' && out.error.code === code, JSON.stringify(out));
  check(`${label}: flagged as a policy refusal, not retryable`, out.error?.policy === true && out.error?.retryable === false);
  check(`${label}: nothing signed`, !f.calls.signOrder);
  // 4.08 locked is the same raw amount as the order's worst case, so every decision is the same.
  const mint = await run(f, 'market_mint', {marketId: MARKET, amount: '4.08'});
  check(`${label}: mint of the same amount gets the same decision`, mint.error?.code === code && !f.calls.mintPair, JSON.stringify(mint));
}
check('pure: exactly at the per-tx cap passes the cap (then the v1 rule)',
  marketSpendRefusal({policy: {version: 1, rules: {[ASSET]: {perTxMax: '100'}}}}, {network: 'ETH-SEP', token: TOKEN, amountRaw: BigInt(100), marketId: MARKET}, true)?.code === 'MARKETS_POLICY_KEY');
check('pure: a key with no policy (operator opted in to unscoped) is allowed',
  marketSpendRefusal({policy: null}, {network: 'ETH-SEP', token: TOKEN, amountRaw: BigInt(10) ** BigInt(30), marketId: MARKET}, true) === null);
check('pure: a key with no policy is refused POLICY_MISSING without VARNIR_ALLOW_UNSCOPED_KEY (policy removed after boot)',
  marketSpendRefusal({policy: null}, {network: 'ETH-SEP', token: TOKEN, amountRaw: BigInt(1), marketId: MARKET}, false)?.code === 'POLICY_MISSING');
{
  const f = fake();
  const out = await run(f, 'market_order_place', ORDER, {allowUnscopedKey: false});
  check('a no-policy key without the opt-in: market_order_place refused POLICY_MISSING, nothing signed', out.error?.code === 'POLICY_MISSING' && out.error.policy === true && !f.calls.signOrder, JSON.stringify(out));
  const mint = await run(f, 'market_mint', {marketId: MARKET, amount: '5'}, {allowUnscopedKey: false});
  check('a no-policy key without the opt-in: market_mint refused POLICY_MISSING', mint.error?.code === 'POLICY_MISSING' && !f.calls.mintPair);
}
check('pure: an unreadable key is refused, never read as "no limits"',
  marketSpendRefusal(null, {network: 'ETH-SEP', token: TOKEN, amountRaw: BigInt(1), marketId: MARKET}, true)?.code === 'POLICY_UNKNOWN');
check('pure: an allowlisted market id passes the recipient check',
  marketSpendRefusal({policy: {version: 1, recipients: [MARKET.toUpperCase()]}}, {network: 'ETH-SEP', token: TOKEN, amountRaw: BigInt(1), marketId: MARKET}, true)?.code === 'MARKETS_POLICY_KEY');
{
  const f = fake({keys: keyWith({version: 1, rules: {[ASSET]: {perTxMax: '1'}}})});
  const cancel = await run(f, 'market_order_cancel', {orderHash: 'f'.repeat(64)});
  check('a policy key can still cancel (no spend check on wind-down)', cancel.status === 'ok' && cancel.umid === 'UMID-CANCEL' && cancel.orderHash === 'f'.repeat(64));
  const merge = await run(f, 'market_merge', {marketId: MARKET, amount: '2.5'});
  check('a policy key can still merge', merge.status === 'ok' && merge.umid === 'UMID-MERGE');
  check('merge passes the human amount to the SDK', JSON.stringify(f.calls.mergePair![0]) === JSON.stringify([{marketId: MARKET, amount: '2.5'}]));
}

// ---------- error mapping: every SDK refusal class ----------
for (const [label, err, code, retryable] of [
  ['VALIDATION "Markets - ..."', new VarnirError('VALIDATION', 'Markets - The maker holds no eligibility record of this tenant'), 'VALIDATION', false],
  ['CONTRACT_REJECTED from the gateways', new VarnirError('CONTRACT_REJECTED', 'Markets - this market is closed for trading'), 'CONTRACT_REJECTED', false],
  ['PLAN_LIMIT', new VarnirError('PLAN_LIMIT', 'Your plan allows 5 open orders', {planLimit: {error: 'Your plan allows 5 open orders', limit: 'openOrders', planId: 'free', count: 5, cap: 5}} as never), 'PLAN_LIMIT', false],
] as const) {
  const f = fake({markets: {postOrder: async () => { throw err; }}});
  const out = await run(f, 'market_order_place', ORDER);
  check(`${label} maps to ${code}`, out.error?.code === code && out.error.retryable === retryable, JSON.stringify(out));
  check(`${label}: the message is the SDK's plain words, no stack`, out.error?.message === err.message && !/\n\s+at /.test(out.error.message));
  if (code === 'PLAN_LIMIT') check('PLAN_LIMIT carries planLimit', out.error.planLimit?.limit === 'openOrders' && out.error.planLimit.cap === 5);
}
{
  // The review's HIGH: once the signed order went to the gateways, no answer is not "not booked". Placing again would
  // sign a NEW order (fresh salt) and could double it.
  const f = fake({markets: {postOrder: async () => { throw new VarnirError('NODE_UNREACHABLE', 'No gateway answered the market order: timeout'); }}});
  const out = await run(f, 'market_order_place', ORDER);
  check('NODE_UNREACHABLE from the post is OUTCOME_UNKNOWN, not retryable', out.error?.code === 'OUTCOME_UNKNOWN' && out.error.retryable === false, JSON.stringify(out));
  check('it returns the signed orderHash and says to check order_status / market_my_orders first', out.orderHash === '1'.repeat(64) && /order_status/.test(out.error.message) && /market_my_orders/.test(out.error.message) && /NEW order/.test(out.error.message));
  const pre = fake({markets: {signOrder: async () => { throw new VarnirError('NODE_UNREACHABLE', `Could not read stream ${MARKET}`); }}});
  const out2 = await run(pre, 'market_order_place', ORDER);
  check('NODE_UNREACHABLE while signing (nothing posted) stays NODE_UNREACHABLE, retryable', out2.error?.code === 'NODE_UNREACHABLE' && out2.error.retryable === true && !pre.calls.postOrder);
  const sm = fake({markets: {signOrder: async () => { throw new VarnirError('VALIDATION', 'Markets - a resolver may not trade in a market it resolves'); }}});
  const out3 = await run(sm, 'market_order_place', ORDER);
  check('a VALIDATION refusal from signOrder keeps its words', out3.error?.code === 'VALIDATION' && out3.error.message === 'Markets - a resolver may not trade in a market it resolves');
  for (const [tool, method, args, hint] of [
    ['market_mint', 'mintPair', {marketId: MARKET, amount: '5'}, 'market_positions'],
    ['market_merge', 'mergePair', {marketId: MARKET, amount: '2.5'}, 'market_positions'],
  ] as const) {
    const mf = fake({markets: {[method]: async () => { throw new VarnirError('NODE_UNREACHABLE', 'No node answered'); }}});
    const r = await run(mf, tool, args);
    check(`${tool}: no answer is OUTCOME_UNKNOWN, not retryable, and says to check ${hint} first`, r.error?.code === 'OUTCOME_UNKNOWN' && r.error.retryable === false && r.error.message.includes(hint), JSON.stringify(r));
  }
}
{
  const f = fake({markets: {mintPair: async () => { throw new LedgerRejection('Markets - balance too low: 5000000 needed'); }}});
  const out = await run(f, 'market_mint', {marketId: MARKET, amount: '5'});
  check('a LedgerRejection maps to its classified code with the contract text', out.status === 'error' && typeof out.error.code === 'string' && out.error.message.includes('Markets - balance too low'), JSON.stringify(out));
  const unknown = toToolFailure(new LedgerRejection('duplicate', {afterTransportFailure: true}));
  check('a LedgerRejection after a transport failure is OUTCOME_UNKNOWN, never a clean refusal', unknown.code === 'OUTCOME_UNKNOWN' && unknown.retryable === false && /do NOT resend/.test(unknown.message));
  const policyAfter = toToolFailure(new LedgerRejection('POLICY_PER_TX_EXCEEDED', {afterTransportFailure: true}));
  check('a POLICY_* refusal after a transport failure keeps its code and policy:true', policyAfter.code === 'POLICY_PER_TX_EXCEEDED' && policyAfter.policy === true, JSON.stringify(policyAfter));
}
{
  const KEY = 'ab'.repeat(32);
  const {registerSecret} = await import('../src/log.js');
  registerSecret(KEY);
  const f = fake({markets: {signOrder: async () => { throw new Error(`signing failed with ${KEY}`); }}});
  const out = await run(f, 'market_order_place', ORDER);
  check('key material in an SDK error is redacted', out.error?.code === 'UNKNOWN' && !out.error.message.includes(KEY), out.error?.message);
}

// ---------- redeem ----------
{
  const open = fake();
  const out = await run(open, 'market_redeem', {marketId: MARKET});
  check('redeem on an open market is refused MARKET_NOT_FINAL, nothing signed', out.error?.code === 'MARKET_NOT_FINAL' && !open.calls.redeem);
  const lone = fake({market: market({finality: {state: 'final', outcome: 'YES', phase: 'voted'}, confirmed: false})});
  const out2 = await run(lone, 'market_redeem', {marketId: MARKET});
  check('redeem on a single-node "final" is refused MARKET_UNCONFIRMED', out2.error?.code === 'MARKET_UNCONFIRMED' && !lone.calls.redeem);
  const fin = fake({market: market({finality: {state: 'final', outcome: 'NO', phase: 'voted'}})});
  const out3 = await run(fin, 'market_redeem', {marketId: MARKET});
  check('redeem on a confirmed final market returns umid, marketId and outcome', out3.status === 'ok' && out3.umid === 'UMID-REDEEM' && out3.outcome === 'NO');
}

// ---------- reads in plain units ----------
{
  const f = fake();
  const none = await run(f, 'markets_list', {});
  check('markets_list without a tenant and no default asks for one', none.error?.code === 'VALIDATION' && !f.calls.listMarkets);
  const list = await run(f, 'markets_list', {}, {marketsTenantId: TENANT});
  check('markets_list uses VARNIR_MARKETS_TENANT as the default', JSON.stringify(f.calls.listMarkets![0]) === JSON.stringify([TENANT]));
  const v = list.markets[0];
  check('a listed market reads in plain units', v.status === 'open' && v.tradesNow === true && v.minOrderShares === '1' && v.maxOrderShares === '100' && v.collateral.label === 'USDT on ETH-SEP');

  const book = await run(f, 'market_book', {marketId: MARKET});
  check('market_book: best bid/ask in cents and what buying each side costs now', book.bestBidCents === 40 && book.bestAskCents === 45 && book.buyYesNowCents === 45 && book.buyNoNowCents === 60);
  check('market_book: shares as human decimals', book.bids[0].shares === '5' && book.asks[0].shares === '3');

  const pos = await run(f, 'market_positions', {marketId: MARKET});
  check('market_positions(marketId): shares and collateral balance in plain units', pos.positions[0].yes === '2.5' && pos.positions[0].no === '0' && pos.positions[0].collateralBalance === '10');
  const all = await run(f, 'market_positions', {});
  check('market_positions(): every market, with question and status', all.positions[0].yes === '2.5' && all.positions[0].no === '0.0001' && all.positions[0].question === market().question);

  const el = await run(f, 'market_eligibility', {tenantId: TENANT});
  check('market_eligibility: mayTrade false with the contract reason', el.mayTrade === false && /no eligibility record/.test(el.refusal));

  const mine = await run(f, 'market_my_orders', {marketId: MARKET});
  const o = mine.orders[0];
  check('market_my_orders: hash, side, outcome, cents, shares and open shares', o.orderHash === 'f'.repeat(64) && o.side === 'buy' && o.outcome === 'YES' && o.priceCents === 40 && o.shares === '10' && o.openShares === '6');

  const st = await run(f, 'order_status', {orderHash: 'f'.repeat(64)});
  check('order_status: the gateway standing with the hash', st.status === 'ok' && st.state === 'resting' && st.orderHash === 'f'.repeat(64));

  const got = await run(f, 'market_get', {marketId: MARKET});
  check('market_get: rules and the resolution trail', got.market.rules === market().rules && got.market.resolution.resolvers.length === 1);
  check('reads signed nothing', !f.calls.signOrder && !f.calls.mintPair && !f.calls.cancelOrder);
}

// ---------- opt-in tools ----------
{
  const proposal = {outcome: 'YES', at: Date.now() - 60_000, by: 'd'.repeat(64), evidenceHash: null};
  const optimistic = (over: Partial<VarnirMarket['resolution']> = {}) => market({resolution: {...market().resolution, kind: 'optimistic', disputeBond: '2000000', proposal, disputeWindowMs: 3_600_000, ...over}});
  const f = fake({market: optimistic()});
  const on = {marketsOptInTools: true};
  for (const [label, m] of [
    ['a set market', market()],
    ['no proposal yet', optimistic({proposal: null})],
    ['already disputed', optimistic({dispute: {by: 'e'.repeat(64), at: Date.now() - 1000}})],
    ['the window has closed', optimistic({disputeWindowMs: 1000})],
  ] as const) {
    const df = fake({market: m});
    const r = await run(df, 'market_dispute', {marketId: MARKET}, on);
    check(`market_dispute pre-check: ${label} is refused VALIDATION before signing`, r.error?.code === 'VALIDATION' && !df.calls.dispute, JSON.stringify(r));
  }
  const vote = await run(f, 'market_resolve_vote', {marketId: MARKET, outcome: 'YES', evidenceHash: '9'.repeat(64)}, on);
  check('market_resolve_vote passes the vote through and returns its umid', vote.umid === 'UMID-VOTE' && JSON.stringify(f.calls.resolveVote![0]) === JSON.stringify([{marketId: MARKET, outcome: 'YES', evidenceHash: '9'.repeat(64)}]));
  const badVote = await run(f, 'market_resolve_vote', {marketId: MARKET, outcome: 'MAYBE', evidenceHash: '9'.repeat(64)}, on);
  check('market_resolve_vote refuses an outcome outside YES/NO/INVALID', badVote.error?.code === 'VALIDATION');
  const disp = await run(f, 'market_dispute', {marketId: MARKET}, on);
  check('market_dispute (no-policy key) posts and reports the bond in plain units', disp.umid === 'UMID-DISPUTE' && disp.bond === '2 USDT on ETH-SEP', JSON.stringify(disp));
  const pf = fake({market: optimistic(), keys: keyWith({version: 1, rules: {[ASSET]: {perTxMax: '1000000'}}})});
  const pdisp = await run(pf, 'market_dispute', {marketId: MARKET}, on);
  check('market_dispute checks the bond against the per-tx cap', pdisp.error?.code === 'POLICY_PER_TX_EXCEEDED' && !pf.calls.dispute);
  const join = await run(f, 'markets_join', {gatewayUrl: 'https://tenant.example', tenantId: TENANT}, on);
  check('markets_join returns the operator answer', join.status === 'ok' && join.access === 'pending');
  const leave = await run(f, 'markets_leave', {gatewayUrl: 'https://tenant.example', tenantId: TENANT}, on);
  check('markets_leave returns the operator answer', leave.access === 'left');
}

// ---------- cancel_order (exchange) refuses a market order, pointing to market_order_cancel ----------
{
  const f = fake();
  (f.client as unknown as {cancelOrder: () => Promise<never>}).cancelOrder = async () => {
    throw new VarnirError('VALIDATION', `Order ${'f'.repeat(64)} is a prediction-market order, not an exchange order: cancel it with the markets cancel (client.markets.cancelOrder).`);
  };
  const tools = toolsOf(f.client);
  const out = await tools.get('cancel_order')!.handler({orderHash: 'f'.repeat(64)}) as Record<string, any>;
  check('cancel_order on a market order points to market_order_cancel, not the SDK method', out.error?.code === 'VALIDATION' && /market_order_cancel/.test(out.error.message) && !/client\.markets/.test(out.error.message), JSON.stringify(out));
  check('cancel_order\'s description says market orders are refused and names market_order_cancel', /market_order_cancel/.test(tools.get('cancel_order')!.description));
  const ok = await toolsOf(fake().client).get('cancel_order')!.handler({orderHash: 'f'.repeat(64)}) as Record<string, any>;
  check('cancel_order still cancels an exchange order', ok.status === 'ok' && ok.umid === 'UMID-SWAP-CANCEL');
}

// ---------- test sweep 2 (2026-11-14): trying to break the market tools ----------
// The spend check at its boundaries: a policy key is ALWAYS refused (Varnir.Markets v1), but with the most specific
// reason. One raw unit over the cap is the cap's refusal; exactly the cap passes it, to the contract's reason.
{
  const spend = (amountRaw: bigint) => ({network: 'ETH-SEP', token: TOKEN, amountRaw, marketId: MARKET});
  const pol = (over: Partial<SpendPolicy>) => ({policy: {rules: {[`eth-sep:${TOKEN.toUpperCase()}`]: {perTxMax: '1000'}}, ...over} as SpendPolicy});
  check('exactly the per-tx cap is inside it (only the contract reason refuses it)', marketSpendRefusal(pol({}), spend(BigInt(1000)), false)?.code === 'MARKETS_POLICY_KEY');
  check('one raw unit over the cap is the cap refusal', marketSpendRefusal(pol({}), spend(BigInt(1001)), false)?.code === 'POLICY_PER_TX_EXCEEDED');
  check('the rule matches network and token case-insensitively', marketSpendRefusal(pol({assetsAllowlisted: true}), spend(BigInt(1)), false)?.code === 'MARKETS_POLICY_KEY');
  check('a rule key with no ":" never matches an asset', marketSpendRefusal({policy: {assetsAllowlisted: true, rules: {'ETH-SEP': {}}} as unknown as SpendPolicy}, spend(BigInt(1)), false)?.code === 'POLICY_ASSET_DENIED');
  check('a negative policy-wide coSignOver is no threshold', marketSpendRefusal({policy: {coSignOver: '-1'} as unknown as SpendPolicy}, spend(BigInt(5)), false)?.code === 'MARKETS_POLICY_KEY');
  check("the asset rule's coSignOver overrides the policy-wide one", marketSpendRefusal({policy: {coSignOver: '1', rules: {[`ETH-SEP:${TOKEN}`]: {coSignOver: '100'}}} as unknown as SpendPolicy}, spend(BigInt(50)), false)?.code === 'MARKETS_POLICY_KEY');
  check('a zero amount is still refused for a policy key (a sell signs no collateral but trades)', marketSpendRefusal(pol({}), spend(BigInt(0)), false)?.code === 'MARKETS_POLICY_KEY');
  check('recipients match the market id case-insensitively', marketSpendRefusal({policy: {recipients: [MARKET.toUpperCase()]} as unknown as SpendPolicy}, spend(BigInt(1)), false)?.code === 'MARKETS_POLICY_KEY');
  check('an unscoped key is refused unless the operator opted in', marketSpendRefusal({policy: undefined} as never, spend(BigInt(1)), false)?.code === 'POLICY_MISSING' && marketSpendRefusal({policy: undefined} as never, spend(BigInt(1)), true) === null);
}

// A malformed policy value on the ledger (a cap that is not an integer string) must fail CLOSED: no order is signed.
{
  const f = fake({keys: keyWith({rules: {[`ETH-SEP:${TOKEN}`]: {perTxMax: '1.5'}}} as unknown as SpendPolicy)});
  const out = await run(f, 'market_order_place', ORDER, {allowUnscopedKey: false});
  check('a malformed perTxMax fails closed: an error and nothing signed', out.status === 'error' && !f.calls.signOrder, JSON.stringify(out));
  const pre = await run(fake({keys: keyWith({rules: {[`ETH-SEP:${TOKEN}`]: {perTxMax: 'abc'}}} as unknown as SpendPolicy)}), 'market_order_preview', ORDER, {allowUnscopedKey: false});
  check('...and the preview says it would not place', pre.status === 'ok' && pre.wouldPlace === false && pre.refusal?.code, JSON.stringify(pre));
}

// The key list cannot be read at preview time: the summary is still shown, and placing is reported as refused.
{
  const f = fake({keys: []});
  (f.client as unknown as {listLedgerKeys: () => Promise<never>}).listLedgerKeys = async () => { throw new VarnirError('NODE_UNREACHABLE', 'no node answered'); };
  const pre = await run(f, 'market_order_preview', ORDER);
  check('preview with an unreadable key list: summary shown, wouldPlace false, the read error as refusal', pre.status === 'ok' && pre.wouldPlace === false && pre.refusal?.code === 'NODE_UNREACHABLE' && typeof pre.summary?.worstCaseCost === 'string', JSON.stringify(pre));
  const place = await run(f, 'market_order_place', ORDER);
  check('placing with an unreadable key list signs nothing', place.status === 'error' && !f.calls.signOrder, JSON.stringify(place));
  const own = await run(fake({keys: [{publicKey: 'SOMEONE-ELSE', policy: null}]}), 'market_order_place', ORDER);
  check("a key list without this server's key is POLICY_UNKNOWN, never 'no limits'", own.error?.code === 'POLICY_UNKNOWN', JSON.stringify(own));
}

// A preview whose size is refused on a market that is not tradable names the market state first.
{
  const out = await run(fake({market: market({finality: {state: 'closed', outcome: null, phase: null}})}), 'market_order_preview', {...ORDER, shares: '0.5'});
  check('preview: an unacceptable size on a closed market reports the market, not the size', out.error?.code === 'MARKET_NOT_OPEN', JSON.stringify(out));
  const tooFine = await run(fake(), 'market_order_preview', {...ORDER, shares: '1.0000001'});
  check('shares finer than the collateral decimals are a VALIDATION refusal', tooFine.error?.code === 'VALIDATION' && /^shares:/.test(tooFine.error.message), JSON.stringify(tooFine));
  const noFee = await run(fake({market: market({fillFeeBps: null})}), 'market_order_preview', {marketId: MARKET, side: 'buy', outcome: 'yes', shares: '10', priceCents: 40});
  check('an unreadable tenant fill fee with no maxFeeBps: refused, nothing guessed', noFee.error?.code === 'VALIDATION' && /maxFeeBps/.test(noFee.error.message), JSON.stringify(noFee));
  const unread = await run(fake({market: market({tenantRead: false})}), 'market_order_place', ORDER);
  check('an unread tenant: not traded', unread.error?.code === 'MARKET_UNCONFIRMED' && unread.error.retryable === true, JSON.stringify(unread));
  const blocked = await run(fake({market: market({tradeBlock: 'The tenant is suspended'})}), 'market_order_place', ORDER);
  check('a trade block: not traded, with its reason', blocked.error?.code === 'MARKET_NOT_OPEN' && /suspended/.test(blocked.error.message), JSON.stringify(blocked));
}

// Hostile or odd answers from a gateway: an order with zero shares, a market that cannot be read for a position.
{
  const zero = fake({markets: {listMyOrders: async () => [{
    order: {maker: 'identity-abc', give: {network: 'ETH-SEP', token: TOKEN, amount: '4000000'}, want: {network: 'market', token: `${MARKET}.no`, amount: '0'}, expire: null},
    orderHash: 'f'.repeat(64), remainingShares: '0',
  }]}});
  const out = await run(zero, 'market_my_orders', {marketId: MARKET});
  check('an order of zero shares from the gateway is an error result, not a crash', out.status === 'error', JSON.stringify(out));
  const sell = fake({markets: {listMyOrders: async () => [{
    order: {maker: 'identity-abc', give: {network: 'market', token: `${MARKET}.no`, amount: '10000000'}, want: {network: 'ETH-SEP', token: TOKEN, amount: '6000000'}, expire: null},
    orderHash: 'e'.repeat(64), remainingShares: '10000000',
  }]}});
  const s = await run(sell, 'market_my_orders', {marketId: MARKET});
  check('a sell order reads as a NO sell at 60 cents, no expiry', s.orders?.[0]?.side === 'sell' && s.orders[0].outcome === 'NO' && s.orders[0].priceCents === 60 && s.orders[0].expires === null, JSON.stringify(s));
  const gone = fake({market: null});
  check('my orders on a market that is not there: not_found', (await run(gone, 'market_my_orders', {marketId: MARKET})).status === 'not_found');
  check('the book of a market that is not there: not_found', (await run(gone, 'market_book', {marketId: MARKET})).status === 'not_found');
  check('one position on a market that is not there: not_found', (await run(gone, 'market_positions', {marketId: MARKET})).status === 'not_found');
  const pos = await run(fake({markets: {getMarket: async () => { throw new Error('node down'); }}}), 'market_positions', {});
  check('positions whose market cannot be read: raw units only, no guessed decimals', pos.status === 'ok' && pos.positions?.[0]?.yes === null && pos.positions[0].yesRaw === '2500000', JSON.stringify(pos));
  const emptyBook = await run(fake({markets: {getDepth: async () => ({marketId: MARKET, bids: [], asks: [], bestBid: null, bestAsk: null})}}), 'market_book', {marketId: MARKET});
  check('an empty book: buy-now prices are null, never 100 - null', emptyBook.buyNoNowCents === null && emptyBook.buyYesNowCents === null, JSON.stringify(emptyBook));
  const noToken = fake();
  (noToken.client as unknown as {getToken: () => Promise<never>}).getToken = async () => { throw new Error('registry down'); };
  const got = await run(noToken, 'market_get', {marketId: MARKET});
  check('an unreadable token registry labels the collateral by its address', got.market?.collateral?.label === `${TOKEN} on ETH-SEP` && got.market.collateral.symbol === null, JSON.stringify(got.market?.collateral));
}

// The full market view with every optional part present.
{
  const full = market({
    resolution: {kind: 'optimistic', resolvers: [], threshold: 0, reporter: 'r'.repeat(64), votes: [{identity: 'v', outcome: 'YES', at: NOW}], proposal: {outcome: 'YES', at: NOW, by: 'r'.repeat(64)}, dispute: {by: 'd'.repeat(64), at: NOW + 1}, ruling: null, bond: null, disputeBond: '5000000', disputeWindowMs: 3_600_000},
    settled: {outcome: 'YES', at: NOW + 2}, supply: {yes: '7000000', no: '7000000'}, pausedAt: NOW,
  } as unknown as Partial<VarnirMarket>);
  const out = await run(fake({market: full}), 'market_get', {marketId: MARKET});
  const r = out.market?.resolution;
  check('market_get shows proposal, dispute, bond, settlement and supply in plain units', r?.proposal?.at === new Date(NOW).toISOString() && r.dispute?.by === 'd'.repeat(64) && r.disputeBond === '5' && out.market.settled?.outcome === 'YES' && out.market.supply?.yes === '7' && out.market.pausedAt === new Date(NOW).toISOString(), JSON.stringify(out.market));
}

// Writes whose state the server checks itself before signing.
{
  const unconfirmed = market({confirmed: false, finality: {state: 'final', outcome: 'YES', phase: null}});
  const red = await run(fake({market: unconfirmed}), 'market_redeem', {marketId: MARKET});
  check('redeem on a one-node status: refused, retryable', red.error?.code === 'MARKET_UNCONFIRMED' && red.error.retryable === true, JSON.stringify(red));
  const notFinal = fake();
  const nf = await run(notFinal, 'market_redeem', {marketId: MARKET});
  check('redeem on an open market: MARKET_NOT_FINAL and nothing sent', nf.error?.code === 'MARKET_NOT_FINAL' && !notFinal.calls.redeem, JSON.stringify(nf));
  const opt = {kind: 'optimistic', resolvers: [], threshold: 0, reporter: 'r'.repeat(64), votes: [], proposal: {outcome: 'YES', at: Date.now() - 1000, by: 'r'.repeat(64)}, dispute: null, ruling: null, bond: null, disputeBond: '2000000', disputeWindowMs: 3_600_000};
  const disputeOf = async (res: unknown, over: Partial<VarnirMarket> = {}, ctxOver: Partial<ToolContext> = {}) => {
    const f = fake({market: market({resolution: res as VarnirMarket['resolution'], ...over})});
    return {out: await run(f, 'market_dispute', {marketId: MARKET}, {marketsOptInTools: true, ...ctxOver}), f};
  };
  const cases: Array<[string, unknown, Partial<VarnirMarket>, string]> = [
    ['a set market has nothing to dispute', {...opt, kind: 'set'}, {}, 'VALIDATION'],
    ['no proposal yet', {...opt, proposal: null}, {}, 'VALIDATION'],
    ['already disputed', {...opt, dispute: {by: 'x', at: 1}}, {}, 'VALIDATION'],
    ['the window has closed (at its last millisecond)', {...opt, proposal: {...opt.proposal, at: Date.now() - 3_600_000}}, {}, 'VALIDATION'],
    ['a one-node status', opt, {confirmed: false}, 'MARKET_UNCONFIRMED'],
  ];
  for (const [what, res, over, code] of cases) {
    const {out, f} = await disputeOf(res, over);
    check(`dispute refused: ${what}`, out.error?.code === code && !f.calls.dispute, JSON.stringify(out));
  }
  const {out: bonded, f: bf} = await disputeOf(opt, {}, {allowUnscopedKey: true});
  check('a dispute inside the window posts the bond, reported in plain units', bonded.status === 'ok' && bonded.bond === '2 USDT on ETH-SEP' && bf.calls.dispute?.length === 1, JSON.stringify(bonded));
  const {out: capped, f: cf} = await (async () => {
    const f = fake({market: market({resolution: opt as unknown as VarnirMarket["resolution"]}), keys: keyWith({rules: {[`ETH-SEP:${TOKEN}`]: {perTxMax: '1999999'}}} as unknown as SpendPolicy)});
    return {out: await run(f, 'market_dispute', {marketId: MARKET}, {marketsOptInTools: true, allowUnscopedKey: false}), f};
  })();
  check('a dispute bond one unit over the per-tx cap is refused before signing', capped.error?.code === 'POLICY_PER_TX_EXCEEDED' && !cf.calls.dispute, JSON.stringify(capped));
  const nullBond = fake({market: market({resolution: {...opt, disputeBond: null} as unknown as VarnirMarket['resolution']})});
  const nb = await run(nullBond, 'market_dispute', {marketId: MARKET}, {marketsOptInTools: true});
  check('a market with no dispute bond disputes with a zero bond', nb.status === 'ok' && nb.bond === '0 USDT on ETH-SEP', JSON.stringify(nb));
  // a mint whose transport fails after sending: not retryable, with what to check
  const lost = fake({markets: {mintPair: async () => { throw new VarnirError('NODE_UNREACHABLE', 'no node answered'); }}});
  const m = await run(lost, 'market_mint', {marketId: MARKET, amount: '5'});
  check('a mint lost in transport: OUTCOME_UNKNOWN, not retryable, check positions first', m.error?.code === 'OUTCOME_UNKNOWN' && m.error.retryable === false && /market_positions/.test(m.error.message), JSON.stringify(m));
  const keysLost = fake();
  (keysLost.client as unknown as {listLedgerKeys: () => Promise<never>}).listLedgerKeys = async () => { throw new VarnirError('NODE_UNREACHABLE', 'no node answered'); };
  const kl = await run(keysLost, 'market_mint', {marketId: MARKET, amount: '5'});
  check('a mint whose key read failed signed nothing: NODE_UNREACHABLE, retryable', kl.error?.code === 'NODE_UNREACHABLE' && kl.error.retryable === true && !keysLost.calls.mintPair, JSON.stringify(kl));
  const other = fake({markets: {mergePair: async () => { throw new LedgerRejection('Markets - not enough shares'); }}});
  const mg = await run(other, 'market_merge', {marketId: MARKET, amount: '1'});
  check('a merge the ledger rejects is that rejection, not an unknown outcome', mg.status === 'error' && mg.error?.code !== 'OUTCOME_UNKNOWN', JSON.stringify(mg));
  const postFails = fake({markets: {postOrder: async () => { throw new LedgerRejection('Markets - bad order'); }}});
  const pf = await run(postFails, 'market_order_place', ORDER);
  check('a post the gateway refuses outright is an error, not OUTCOME_UNKNOWN', pf.status === 'error' && pf.error?.code !== 'OUTCOME_UNKNOWN', JSON.stringify(pf));
}

// ---------- list reads are bounded (growth sweep item 25 and backlog item 6) ----------
{
  // market_positions: one market read per position, at most LIST_READ_CONCURRENCY at once and POSITIONS_MAX per call.
  let inFlight = 0;
  let peak = 0;
  const many = Array.from({length: POSITIONS_MAX + 30}, (_, i) => ({marketId: i.toString(16).padStart(64, '0'), identity: 'identity-abc', yes: '1000000', no: '0', collateralBalance: null}));
  const f = fake({markets: {
    listPositions: async () => many,
    getMarket: async (id) => {
      inFlight++; peak = Math.max(peak, inFlight);
      await new Promise(r => setTimeout(r, 1));
      inFlight--;
      return market({marketId: id as string});
    },
  }});
  const out = await run(f, 'market_positions', {});
  check('market_positions reads at most POSITIONS_MAX markets per call', f.calls.getMarket!.length === POSITIONS_MAX, String(f.calls.getMarket?.length));
  check('market_positions runs at most LIST_READ_CONCURRENCY market reads at once', peak > 1 && peak <= LIST_READ_CONCURRENCY, String(peak));
  check('market_positions says it truncated, with the total and how to read the rest',
    out.positions.length === POSITIONS_MAX && out.truncated === true && out.total === many.length && /marketId/.test(out.note), JSON.stringify({n: out.positions.length, t: out.truncated, total: out.total}));
  check('market_positions keeps the input order', out.positions[0].marketId === many[0]!.marketId && out.positions[POSITIONS_MAX - 1].marketId === many[POSITIONS_MAX - 1]!.marketId);
  const small = await run(fake(), 'market_positions', {});
  check('market_positions under the cap carries no truncation note', small.truncated === undefined && small.note === undefined);

  // markets_list: one collateral (registry) read per distinct collateral, not per market.
  const OTHER = '0x' + 'd'.repeat(40);
  const ms = [market(), market({marketId: '1'.repeat(64)}), market({marketId: '2'.repeat(64)}), market({marketId: '3'.repeat(64), collateral: {network: 'ETH-SEP', token: OTHER, decimals: 6}})];
  const lf = fake({markets: {listMarkets: async (tenantId) => ({tenantId, markets: ms, unreadable: []})}});
  const listed = await run(lf, 'markets_list', {tenantId: TENANT});
  check('markets_list reads each distinct collateral once', lf.calls.getToken!.length === 2 && listed.markets.length === 4, String(lf.calls.getToken?.length));

  // mapPool: order kept, bound held, empty input fine.
  let live = 0;
  let top = 0;
  const res = await mapPool([5, 1, 4, 2, 3, 0, 6], 3, async n => { live++; top = Math.max(top, live); await new Promise(r => setTimeout(r, n)); live--; return n * 2; });
  check('mapPool keeps input order and never exceeds its limit', JSON.stringify(res) === '[10,2,8,4,6,0,12]' && top <= 3, `${res} ${top}`);
  check('mapPool on nothing is nothing', (await mapPool([], 4, async () => 1)).length === 0);
}

if (failed > 0) { console.error(`\n${failed} markets-tools check(s) failed`); process.exit(1); }
console.log('\nAll markets-tools checks passed');
