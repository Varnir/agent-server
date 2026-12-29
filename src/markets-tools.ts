import {z} from 'zod';
import type {VarnirClient, VarnirMarket} from '@varnir/chain-client';
import {fromRawAmount, toRawAmount} from '@varnir/chain-client';
import {samePublicKey} from './key-match.js';
import {marketSpendRefusal} from './guard.js';
import {toToolFailure} from './tool-error.js';
import type {ToolContext, ToolDef} from './tools.js';

/**
 * Prediction-market tools over `client.markets` (the TypeScript SDK's src/markets.ts; tool list from
 * the markets SDK design section 7).
 *
 * Every write here re-reads the market first and refuses BEFORE signing when the market is not open for trading, when
 * its status came from a single node (`confirmed: false`) or its tenant could not be read, and, for anything that
 * spends collateral, when guard.ts marketSpendRefusal says the key's spending policy refuses it. A read error is
 * thrown, so guarded() reports it and nothing is signed.
 */

type DefineTool = (
  name: string, title: string, description: string, write: boolean,
  inputSchema: z.ZodRawShape, fn: (a: Record<string, unknown>) => Promise<unknown>,
) => ToolDef;

type Failure = {status: 'error'; error: {code: string; message: string; retryable: boolean; policy: boolean}};

const fail = (code: string, message: string, retryable = false): Failure =>
  ({status: 'error', error: {code, message, retryable, policy: false}});

const HEX64 = /^[0-9a-f]{64}$/;
const hex64 = (what: string) => z.string().regex(HEX64, `${what} must be 64 lowercase hex characters`);
const marketIdArg = hex64('marketId').describe('The market id (64 lowercase hex), from markets_list or market_positions.');
const decimalArg = (what: string) => z.string().regex(/^[0-9]+(\.[0-9]+)?$/, `${what} must be a plain decimal string, e.g. '10' or '2.5'`);

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** What every description that touches markets says, so no tool can be read as advice or a promise. */
const RESOLUTION_NOTE =
  "A market's outcome is decided by its own resolvers (or reporter and arbiters) under its rules, not by this server or by you. Nothing here is advice and no outcome is guaranteed.";

interface Collateral {
  network: string;
  token: string;
  decimals: number;
  /** From the token registry; null when the registry does not know the token. */
  symbol: string | null;
  label: string;
}

/** The market's collateral with its registry symbol: a label like 'USDT on ETH-SEP'. Never throws. */
async function collateralOf(client: VarnirClient, c: {network: string; token: string; decimals: number}): Promise<Collateral> {
  const symbol = await client.getToken(c.network, c.token).then(t => t?.symbol ?? null).catch(() => null);
  return {...c, symbol, label: `${symbol ?? c.token} on ${c.network}`};
}

/** At most this many ledger reads run at once for one list call (markets_list, market_positions). */
export const LIST_READ_CONCURRENCY = 6;
/** At most this many positions are looked up (one market read each) in one market_positions call; the rest are named as truncated. */
export const POSITIONS_MAX = 100;

/** `fn` over `items`, at most `limit` at a time, results in input order. */
export async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({length: Math.min(limit, items.length)}, worker));
  return out;
}

/** collateralOf, one registry read per distinct (network, token) for the life of the returned function (one tool call). */
function collateralMemo(client: VarnirClient) {
  const seen = new Map<string, Promise<Collateral>>();
  return (c: {network: string; token: string; decimals: number}): Promise<Collateral> => {
    const k = `${c.network}|${c.token}|${c.decimals}`;
    let hit = seen.get(k);
    if (!hit) seen.set(k, (hit = collateralOf(client, c)));
    return hit;
  };
}

const sharesOf = (raw: string | null, decimals: number) => (raw === null ? null : fromRawAmount(raw, decimals));

/** A market in plain units: prices in cents, shares and collateral as human decimals, times as ISO strings. */
function marketView(m: VarnirMarket, col: Collateral, detail: boolean) {
  const base = {
    marketId: m.marketId,
    tenantId: m.tenantId,
    question: m.question,
    status: m.finality.state,
    outcome: m.finality.outcome,
    tradesNow: m.finality.state === 'open' && m.tenantRead && m.tradeBlock === null,
    tradeBlock: m.tradeBlock,
    confirmed: m.confirmed,
    closeAt: iso(m.closeAt),
    resolveBy: iso(m.resolveBy),
    collateral: col,
    minOrderShares: sharesOf(m.caps.minOrder, col.decimals),
    maxOrderShares: sharesOf(m.caps.maxOrder, col.decimals),
    fillFeeBps: m.fillFeeBps,
  };
  if (!detail) return base;
  const r = m.resolution;
  return {
    ...base,
    rules: m.rules,
    phase: m.finality.phase,
    maxPerUserShares: sharesOf(m.caps.maxPerUser, col.decimals),
    allowedJurisdictions: m.allowJ,
    resolution: {
      kind: r.kind,
      resolvers: r.resolvers,
      threshold: r.threshold,
      reporter: r.reporter,
      votes: r.votes.map(v => ({identity: v.identity, outcome: v.outcome, at: iso(v.at)})),
      proposal: r.proposal ? {outcome: r.proposal.outcome, at: iso(r.proposal.at), by: r.proposal.by} : null,
      dispute: r.dispute ? {by: r.dispute.by, at: iso(r.dispute.at)} : null,
      ruling: r.ruling,
      disputeBond: sharesOf(r.disputeBond, col.decimals),
      disputeWindowMs: r.disputeWindowMs,
    },
    settled: m.settled ? {outcome: m.settled.outcome, at: iso(m.settled.at)} : null,
    supply: m.supply ? {yes: sharesOf(m.supply.yes, col.decimals), no: sharesOf(m.supply.no, col.decimals)} : null,
    pausedAt: iso(m.pausedAt),
  };
}

/** Why a market must not be traded right now, or null. Status from one node, or an unread tenant, is "do not trade". */
function notTradable(m: VarnirMarket): Failure | null {
  if (!m.confirmed) {
    return fail('MARKET_UNCONFIRMED', `Market ${m.marketId}'s status was read from a single ledger node, so a fresh dispute or close could be missing. Not trading on it. Try again shortly.`, true);
  }
  if (!m.tenantRead) {
    return fail('MARKET_UNCONFIRMED', `The tenant of market ${m.marketId} could not be read, so whether it trades now is unknown. Not trading on it. Try again shortly.`, true);
  }
  if (m.finality.state !== 'open') {
    return fail('MARKET_NOT_OPEN', `Market ${m.marketId} is ${m.finality.state}${m.finality.outcome ? ` (outcome ${m.finality.outcome})` : ''}, not open for trading. Nothing was signed.`);
  }
  if (m.tradeBlock) return fail('MARKET_NOT_OPEN', `${m.tradeBlock}. Nothing was signed.`);
  return null;
}

/** Raw collateral units from a human decimal, or a VALIDATION failure in plain words. */
function rawOf(amount: string, decimals: number, what: string): bigint | Failure {
  try {
    return BigInt(toRawAmount(amount, decimals));
  } catch (e) {
    return fail('VALIDATION', `${what}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The size rules the market enforces, checked here so the worst-case cost is computed on a size it would accept. */
function sizeRefusal(raw: bigint, m: VarnirMarket, decimals: number, what: string): Failure | null {
  if (raw <= BigInt(0)) return fail('VALIDATION', `${what} must be greater than 0.`);
  if (raw % BigInt(100) !== BigInt(0)) return fail('VALIDATION', `${what} must be a multiple of ${fromRawAmount('100', decimals)} (100 raw units).`);
  if (raw < BigInt(m.caps.minOrder)) return fail('VALIDATION', `${what} ${fromRawAmount(raw.toString(), decimals)} is below this market's minimum of ${fromRawAmount(m.caps.minOrder, decimals)}.`);
  if (raw > BigInt(m.caps.maxOrder)) return fail('VALIDATION', `${what} ${fromRawAmount(raw.toString(), decimals)} is above this market's maximum per order of ${fromRawAmount(m.caps.maxOrder, decimals)}.`);
  return null;
}

export interface OrderInput {
  marketId: string;
  side: 'buy' | 'sell';
  outcome: 'yes' | 'no';
  shares: string;
  priceCents: number;
  maxFeeBps?: number;
}

/**
 * The confirmation summary of a market order, from Varnir.Markets runMatch (the taker B pays the fee,
 * `floor(usdtB * bps / 10000)`, on its collateral leg `usdtB`; a maker pays none):
 *  - a BUY never pays more than shares x price for its shares (the contract checks it), so as a taker its fee is at
 *    most the fee cap on that leg, and its worst-case cost is the leg plus that fee;
 *  - a SELL pays no collateral at all: its fee comes out of what it receives. But its collateral leg can be LARGER than
 *    shares x price (a sell taker meets a higher bid, or a NO seller at 1 cent makes its leg 99 cents a share), so the
 *    fee can exceed the fee cap at its own price: the most it can be is the cap on 99 cents a share. What it receives
 *    after the fee never falls below its own leg less the fee on that leg (x - floor(x * r) only grows with x).
 * Pure, given the market read.
 */
export function quoteMarketOrder(m: VarnirMarket, col: Collateral, a: OrderInput): {quote: Record<string, unknown>; sharesRaw: bigint; worstRaw: bigint} | Failure {
  const sharesRaw = rawOf(a.shares, col.decimals, 'shares');
  if (typeof sharesRaw !== 'bigint') return sharesRaw;
  const size = sizeRefusal(sharesRaw, m, col.decimals, 'shares');
  if (size) return size;
  const feeBps = a.maxFeeBps ?? m.fillFeeBps;
  if (feeBps === null || feeBps === undefined) {
    return fail('VALIDATION', "The tenant's fill fee cannot be read, so the fee cap is unknown: pass maxFeeBps (the most, in basis points, this order may pay as a taker).");
  }
  const bps = BigInt(feeBps);
  const fee = (leg: bigint) => (leg * bps) / BigInt(10000);
  const legRaw = (sharesRaw * BigInt(a.priceCents)) / BigInt(100);
  const h = (raw: bigint) => fromRawAmount(raw.toString(), col.decimals);
  const unit = col.symbol ?? col.label;
  const side = a.outcome.toUpperCase();
  const base = {
    marketId: m.marketId,
    question: m.question,
    closeAt: iso(m.closeAt),
    side: a.side,
    outcome: side,
    shares: h(sharesRaw),
    priceCents: a.priceCents,
    collateral: col.label,
    feeCapBps: feeBps,
  };
  if (a.side === 'buy') {
    const maxFeeRaw = fee(legRaw);
    const worstRaw = legRaw + maxFeeRaw;
    return {
      sharesRaw, worstRaw,
      quote: {
        ...base, cost: h(legRaw), maxFee: h(maxFeeRaw), worstCaseCost: h(worstRaw), payoutIfWins: h(sharesRaw),
        note: `Pays at most ${h(legRaw)} ${unit} (${a.priceCents} cents a share) for ${h(sharesRaw)} ${side} shares, plus at most ${h(maxFeeRaw)} in taker fee: ${h(worstRaw)} in all. Each share pays one whole ${unit} if ${side} wins. ${RESOLUTION_NOTE}`,
      },
    };
  }
  const maxFeeRaw = fee((sharesRaw * BigInt(99)) / BigInt(100));
  const minReceiveRaw = legRaw - fee(legRaw);
  return {
    sharesRaw, worstRaw: BigInt(0),
    quote: {
      ...base, proceeds: h(legRaw), minReceiveAfterFees: h(minReceiveRaw), maxFee: h(maxFeeRaw), worstCaseCost: h(BigInt(0)), payoutIfWins: null,
      note: `Sells ${h(sharesRaw)} ${side} shares (already held) at no less than ${a.priceCents} cents a share, ${h(legRaw)} ${unit} in all; after the taker fee it receives at least ${h(minReceiveRaw)} ${unit}. It pays no collateral: any fee, at most ${h(maxFeeRaw)}, comes out of what it receives. ${RESOLUTION_NOTE}`,
    },
  };
}

/**
 * Runs a ledger write whose NODE_UNREACHABLE can come after the transaction was sent (sendToStreamNode): reported as
 * OUTCOME_UNKNOWN, with what to check first, because a blind retry repeats the write.
 */
async function unknownIfUnreachable<T>(write: () => Promise<T>, check: string): Promise<T | Failure> {
  try {
    return await write();
  } catch (e) {
    const f = toToolFailure(e);
    if (f.code !== 'NODE_UNREACHABLE') throw e;
    return fail('OUTCOME_UNKNOWN', `${f.message}. The write may or may not have reached the ledger. ${check}`, false);
  }
}

export function buildMarketTools(ctx: ToolContext, def: DefineTool): ToolDef[] {
  const {client} = ctx;
  const markets = client.markets;
  const testnet = /testnet/i.test(ctx.network);
  const networkNote = testnet
    ? `These markets are on the ${ctx.network} network: TESTNET collateral with no real-world value (play money).`
    : `These markets are on the ${ctx.network} network.`;

  /** The market for a write, or the failure that stops it. A null market is NOT_FOUND; a read error throws. */
  // These two only read, before anything is signed, so a node that did not answer is a retryable read failure and not the
  // unknown outcome a write tool reports.
  const readMarket = async (marketId: string): Promise<{market: VarnirMarket; col: Collateral} | Failure> => {
    try {
      const market = await markets.getMarket(marketId);
      if (!market) return fail('NOT_FOUND', `${marketId} is not a market on this network.`);
      return {market, col: await collateralOf(client, market.collateral)};
    } catch (e) {
      return {status: 'error', error: toToolFailure(e)};
    }
  };

  /** guard.ts marketSpendRefusal against this server's own key, read fresh from the ledger. */
  const spendRefusal = async (m: VarnirMarket, amountRaw: bigint) => {
    let keys: Awaited<ReturnType<typeof client.listLedgerKeys>>;
    try {
      keys = await client.listLedgerKeys();
    } catch (e) {
      return {status: 'error' as const, error: toToolFailure(e)};
    }
    const mine = keys.find(k => samePublicKey(k.publicKey, ctx.publicKeyHex)) ?? null;
    const refusal = marketSpendRefusal(mine, {network: m.collateral.network, token: m.collateral.token, amountRaw, marketId: m.marketId}, ctx.allowUnscopedKey === true);
    return refusal ? {status: 'error' as const, error: refusal} : null;
  };

  const orderSchema = {
    marketId: marketIdArg,
    side: z.enum(['buy', 'sell']).describe("'buy' to pay collateral for shares, 'sell' to sell shares already held."),
    outcome: z.enum(['yes', 'no']).describe('Which outcome the shares are on.'),
    shares: decimalArg('shares').describe("Number of shares as a decimal STRING, e.g. '10'. One share pays one whole collateral token if its outcome wins."),
    priceCents: z.number().int().min(1).max(99).describe('Limit price per share in whole cents, 1 to 99 (the market-implied probability in percent).'),
    maxFeeBps: z.number().int().min(0).max(10000).optional().describe("The most this order may pay as a taker, in basis points of its collateral leg. Defaults to the tenant's current fill fee."),
  };
  const placeSchema = {
    ...orderSchema,
    maxFeeBps: z.number().int().min(0).max(10000).optional().describe('REQUIRED: the fee cap, in basis points, this order signs: pass the `feeCapBps` market_order_preview returned, so the fee cannot change between the preview the user confirmed and the order.'),
  };

  const tools: ToolDef[] = [
    // ---------- reads ----------
    def('markets_list', 'List prediction markets',
      `List a tenant's prediction markets: question, status (open, closed, pending or final, with the outcome once final), whether each trades now, close and resolve-by times, collateral and order size limits. ${networkNote} ${RESOLUTION_NOTE}`, false,
      {tenantId: hex64('tenantId').optional().describe(`The tenant (operator) whose markets to list${ctx.marketsTenantId ? `; defaults to ${ctx.marketsTenantId}` : '. Ask the user for it if you do not have one'}.`)},
      async a => {
        const tenantId = (a.tenantId as string | undefined) ?? ctx.marketsTenantId ?? null;
        if (!tenantId) return fail('VALIDATION', 'tenantId is required: no default tenant is configured (VARNIR_MARKETS_TENANT). Ask the user which operator\'s markets to list.');
        const list = await markets.listMarkets(tenantId);
        // Markets mostly share one collateral: one registry read per distinct collateral, a few at a time.
        const col = collateralMemo(client);
        const views = await mapPool(list.markets, LIST_READ_CONCURRENCY, async m => marketView(m, await col(m.collateral), false));
        return {status: 'ok', tenantId, markets: views, unreadable: list.unreadable};
      }),

    def('market_get', 'Get prediction market',
      `Read one prediction market in full: question, rules, status and outcome, whether it trades now and why not, times, collateral, caps, fill fee, and the resolution trail (resolvers, votes, proposal, dispute, ruling). If \`confirmed\` is false the status came from one ledger node and may miss a fresh dispute: do not treat it as final. ${networkNote} ${RESOLUTION_NOTE}`, false,
      {marketId: marketIdArg},
      async a => {
        const m = await markets.getMarket(a.marketId as string);
        if (!m) return {status: 'not_found', note: `${String(a.marketId)} is not a market on this network.`};
        return {status: 'ok', market: marketView(m, await collateralOf(client, m.collateral), true)};
      }),

    def('market_book', 'Get market order book',
      'Read a market\'s order book on the YES line: price levels (cents) with the shares resting at each, and the best bid and ask. A NO order at q cents shows on the YES line at 100 - q, so buying NO now costs 100 - bestBid cents and buying YES costs bestAsk. Empty sides are null. The book is the gateways\' memory; the ledger settles every match.', false,
      {marketId: marketIdArg},
      async a => {
        const [m, depth] = await Promise.all([markets.getMarket(a.marketId as string), markets.getDepth(a.marketId as string)]);
        if (!m) return {status: 'not_found', note: `${String(a.marketId)} is not a market on this network.`};
        const level = (l: {yesPrice: number; shares: string; orders: number}) => ({yesPriceCents: l.yesPrice, shares: fromRawAmount(l.shares, m.collateral.decimals), orders: l.orders});
        return {
          status: 'ok', marketId: depth.marketId, question: m.question, marketStatus: m.finality.state,
          bestBidCents: depth.bestBid, bestAskCents: depth.bestAsk,
          buyYesNowCents: depth.bestAsk, buyNoNowCents: depth.bestBid === null ? null : 100 - depth.bestBid,
          bids: depth.bids.map(level), asks: depth.asks.map(level),
        };
      }),

    def('market_positions', 'Get market positions',
      "Read this identity's prediction-market positions: YES and NO shares held, per market. With a marketId, that market only, plus this identity's balance of its collateral. Without one, at most the first 100 positions (\`truncated\` says when there are more). Shares are human decimals; one share pays one whole collateral token if its outcome wins.", false,
      {marketId: marketIdArg.optional()},
      async a => {
        if (a.marketId) {
          const [m, p] = await Promise.all([markets.getMarket(a.marketId as string), markets.getPosition(a.marketId as string)]);
          if (!m) return {status: 'not_found', note: `${String(a.marketId)} is not a market on this network.`};
          const col = await collateralOf(client, m.collateral);
          return {
            status: 'ok',
            positions: [{marketId: p.marketId, question: m.question, marketStatus: m.finality.state, outcome: m.finality.outcome,
              yes: fromRawAmount(p.yes, col.decimals), no: fromRawAmount(p.no, col.decimals),
              collateral: col.label, collateralBalance: sharesOf(p.collateralBalance, col.decimals)}],
          };
        }
        const list = await markets.listPositions();
        // One market read per position: a few at a time, and at most POSITIONS_MAX per call.
        const shown = list.slice(0, POSITIONS_MAX);
        const positions = await mapPool(shown, LIST_READ_CONCURRENCY, async p => {
          const m = await markets.getMarket(p.marketId).catch(() => null);
          if (!m) return {marketId: p.marketId, question: null, marketStatus: null, outcome: null, yesRaw: p.yes, noRaw: p.no, yes: null, no: null, note: 'The market could not be read now: raw units only.'};
          return {marketId: p.marketId, question: m.question, marketStatus: m.finality.state, outcome: m.finality.outcome,
            yes: fromRawAmount(p.yes, m.collateral.decimals), no: fromRawAmount(p.no, m.collateral.decimals)};
        });
        if (list.length > shown.length) {
          return {status: 'ok', positions, truncated: true, total: list.length,
            note: `Showing the first ${shown.length} of ${list.length} positions. Ask for one market with marketId to read any other.`};
        }
        return {status: 'ok', positions};
      }),

    def('market_eligibility', 'Get market eligibility',
      "Read whether this identity may trade a tenant's markets now: its eligibility record from that tenant (tier, jurisdiction, expiry) and, when refused, the contract's reason. With a marketId, that market's own jurisdiction list is checked too. Tenants decide who may trade; this only reads it.", false,
      {tenantId: hex64('tenantId').describe('The tenant (operator) id, from markets_list or market_get.'), marketId: marketIdArg.optional()},
      async a => {
        const e = await markets.getEligibility(a.tenantId as string, {marketId: a.marketId as string | undefined});
        return {
          status: 'ok', tenantId: e.tenantId, identity: e.identity, mayTrade: e.tradeRefusal === null, refusal: e.tradeRefusal,
          record: e.record ? {...e.record, issued: iso(e.record.issued), expires: iso(e.record.expires)} : null,
        };
      }),

    def('market_my_orders', 'List my market orders',
      "List this identity's resting orders in one market: order hash, side, outcome, price in cents, shares ordered and still open, expiry. Use the order hash with market_order_cancel or order_status.", false,
      {marketId: marketIdArg},
      async a => {
        const [m, mine] = await Promise.all([markets.getMarket(a.marketId as string), markets.listMyOrders(a.marketId as string)]);
        if (!m) return {status: 'not_found', note: `${String(a.marketId)} is not a market on this network.`};
        const d = m.collateral.decimals;
        const orders = mine.map(o => {
          const buy = o.order.want.network === 'market';
          const pos = buy ? o.order.want : o.order.give;
          const coll = buy ? o.order.give : o.order.want;
          return {
            orderHash: o.orderHash, side: buy ? 'buy' : 'sell', outcome: pos.token.endsWith('.yes') ? 'YES' : 'NO',
            priceCents: Number((BigInt(coll.amount) * BigInt(100)) / BigInt(pos.amount)),
            shares: fromRawAmount(pos.amount, d), openShares: fromRawAmount(o.remainingShares, d), expires: iso(o.order.expire),
          };
        });
        return {status: 'ok', marketId: m.marketId, question: m.question, orders};
      }),

    def('order_status', 'Get order status',
      "Read one order's standing on the gateways by its order hash, for a market order or an exchange order: `resting` (with shares, or for an exchange order the amount, filled so far), `refused` with the ledger's reason (it will not be retried), or `not-present` (filled, cancelled, expired or never booked).", false,
      {orderHash: hex64('orderHash').describe('The order hash from market_order_place, market_my_orders or the exchange tools.')},
      async a => ({status: 'ok', orderHash: a.orderHash, ...(await markets.getOrderStatus(a.orderHash as string))})),

    def('market_order_preview', 'Preview market order',
      `Work out a prediction-market order WITHOUT signing anything: the confirmation summary (market question, close time, side, outcome, shares, price in cents, cost or proceeds, fee cap in basis points (\`feeCapBps\`), the most fee it can pay, worst-case cost, and for a sell the least it receives after fees) and whether this server would place it now (market open, status confirmed, this key's spending policy). Show the summary to the user and get their go-ahead before market_order_place, and pass it the returned \`feeCapBps\` as \`maxFeeBps\`. ${networkNote} ${RESOLUTION_NOTE}`, false,
      orderSchema,
      async a => {
        const read = await readMarket(a.marketId as string);
        if ('status' in read) return read;
        const q = quoteMarketOrder(read.market, read.col, a as unknown as OrderInput);
        if ('status' in q) return notTradable(read.market) ?? q;
        // A key list that cannot be read still leaves a summary to show: it is reported as the refusal, as placing would.
        const blocked = notTradable(read.market)
          ?? (await spendRefusal(read.market, q.worstRaw).catch(e => ({status: 'error' as const, error: toToolFailure(e)})));
        return {status: 'ok', feeCapBps: q.quote.feeCapBps, summary: q.quote, wouldPlace: blocked === null, refusal: blocked ? blocked.error : null};
      }),

    // ---------- writes ----------
    def('market_order_place', 'Place market order',
      `Sign and post a prediction-market limit order: buy or sell YES or NO shares at a price in cents. It fills against resting orders at once where the book crosses; the rest rests on the book until it fills, expires (at the market's close by default) or is cancelled. Before signing, the server re-reads the market and refuses if it is not open, if its status is unconfirmed, or if this key's spending policy refuses the worst-case cost (Varnir.Markets v1 refuses every key that carries a spending policy, so a policy-scoped agent key cannot trade markets yet). Confirm the summary (use market_order_preview) with the user first, and pass its \`feeCapBps\` as \`maxFeeBps\` (required). Returns the order hash and the same summary; \`posted\` means booked, not filled: check order_status. Refused with PLAN_LIMIT when the account already has as many open orders as its plan allows. OUTCOME_UNKNOWN means the signed order may have been booked although no gateway answered: check order_status with the returned orderHash, or market_my_orders, before placing again - a new call signs a NEW order. ${networkNote} ${RESOLUTION_NOTE}`, true,
      placeSchema,
      async a => {
        if (a.maxFeeBps === undefined) {
          return fail('VALIDATION', 'maxFeeBps is required: pass the feeCapBps that market_order_preview returned (and the user confirmed), so the fee this order may pay cannot change between the preview and the order. Nothing was signed.');
        }
        const read = await readMarket(a.marketId as string);
        if ('status' in read) return read;
        const closed = notTradable(read.market);
        if (closed) return closed;
        const q = quoteMarketOrder(read.market, read.col, a as unknown as OrderInput);
        if ('status' in q) return q;
        const blocked = await spendRefusal(read.market, q.worstRaw);
        if (blocked) return blocked;
        // Signed, then posted, as two steps: once a signed order has gone to the gateways, a transport failure does not
        // mean it was not booked, and placing again would sign a second order with a fresh salt.
        let signed: Awaited<ReturnType<typeof markets.signOrder>>;
        try {
          signed = await markets.signOrder({
            marketId: read.market.marketId, side: a.side as 'buy' | 'sell', outcome: a.outcome as 'yes' | 'no',
            shares: a.shares as string, priceCents: a.priceCents as number, maxFeeBps: a.maxFeeBps as number,
          });
        } catch (e) {
          // Nothing has been posted yet, so a node that did not answer is a plain retryable read failure.
          return {status: 'error', error: toToolFailure(e)};
        }
        let acceptedBy: number;
        try {
          ({acceptedBy} = await markets.postOrder(signed));
        } catch (e) {
          const f = toToolFailure(e);
          if (f.code !== 'NODE_UNREACHABLE') throw e;
          return {
            status: 'error', orderHash: signed.orderHash, marketId: read.market.marketId,
            error: {code: 'OUTCOME_UNKNOWN', message: `The signed order ${signed.orderHash} may or may not have been booked: not every gateway answered. Check order_status with this orderHash, or market_my_orders, before placing again: a new call signs a NEW order. ${f.message}`, retryable: false, policy: false},
          };
        }
        return {
          status: 'posted', orderHash: signed.orderHash, marketId: read.market.marketId, acceptedBy, summary: q.quote,
          note: 'Booked on the gateways. Whether and how much it filled is in order_status; a fill settles on the ledger.',
        };
      }),

    def('market_order_cancel', 'Cancel market order',
      "Cancel one of this identity's own resting prediction-market orders by its order hash (from market_my_orders or market_order_place), on the ledger, then drop it from the gateways' books. Use cancel_order for an exchange order instead.", true,
      {orderHash: hex64('orderHash').describe('The market order hash to cancel.')},
      async a => {
        const r = await markets.cancelOrder(a.orderHash as string);
        return {status: 'ok', umid: r.umid, orderHash: r.orderHash};
      }),

    def('market_mint', 'Mint YES+NO pair',
      `Lock an amount of a market's collateral for the same number of YES and NO shares (a complete set: together they always pay back the amount). Spends collateral, so it is checked against this key's spending policy like an order; refused before signing unless the market is open and confirmed. ${networkNote}`, true,
      {marketId: marketIdArg, amount: decimalArg('amount').describe("Collateral to lock, as a decimal STRING, e.g. '5'; yields that many YES and that many NO shares.")},
      async a => {
        const read = await readMarket(a.marketId as string);
        if ('status' in read) return read;
        const raw = rawOf(a.amount as string, read.col.decimals, 'amount');
        if (typeof raw !== 'bigint') return raw;
        const blocked = sizeRefusal(raw, read.market, read.col.decimals, 'amount') ?? notTradable(read.market) ?? (await spendRefusal(read.market, raw));
        if (blocked) return blocked;
        const r = await unknownIfUnreachable(() => markets.mintPair({marketId: read.market.marketId, amount: a.amount as string}),
          'Check market_positions (and the collateral balance) before minting again: a second call would mint a second pair.');
        if ('status' in r) return r;
        return {status: 'ok', umid: r.umid, marketId: read.market.marketId, minted: {yes: a.amount, no: a.amount, cost: `${String(a.amount)} ${read.col.label}`}};
      }),

    def('market_merge', 'Merge YES+NO pair',
      "Burn an equal number of YES and NO shares held in one market for the same amount of collateral back. Returns this identity's own collateral, so no spending check applies; refused once the market is final (use market_redeem then).", true,
      {marketId: marketIdArg, amount: decimalArg('amount').describe("Pairs to merge, as a decimal STRING, e.g. '2.5'.")},
      async a => {
        const r = await unknownIfUnreachable(() => markets.mergePair({marketId: a.marketId as string, amount: a.amount as string}),
          'Check market_positions before merging again: a second call would merge a second time.');
        if ('status' in r) return r;
        return {status: 'ok', umid: r.umid, marketId: a.marketId};
      }),

    def('market_redeem', 'Redeem final market',
      `Burn every YES and NO share this identity holds in a FINAL market and receive its payout from the locked collateral. Refused unless the market is final with a status confirmed by more than one ledger node. ${RESOLUTION_NOTE}`, true,
      {marketId: marketIdArg},
      async a => {
        const read = await readMarket(a.marketId as string);
        if ('status' in read) return read;
        if (!read.market.confirmed) return fail('MARKET_UNCONFIRMED', `Market ${read.market.marketId}'s status was read from a single ledger node; not redeeming on it. Try again shortly.`, true);
        if (read.market.finality.state !== 'final') return fail('MARKET_NOT_FINAL', `Market ${read.market.marketId} is ${read.market.finality.state}, not final: nothing can be redeemed yet.`);
        const r = await markets.redeem(read.market.marketId);
        return {status: 'ok', umid: r.umid, marketId: read.market.marketId, outcome: read.market.finality.outcome};
      }),
  ];

  if (!ctx.marketsOptInTools) return tools;

  // ---------- opt-in (VARNIR_MARKETS_OPT_IN_TOOLS) ----------
  return [
    ...tools,
    def('market_resolve_vote', 'Vote on market outcome',
      "Cast this identity's one resolver vote on a market it resolves (set markets only), between the close and the resolve-by time. Only for an identity named as one of the market's resolvers, and the ledger requires its stake-100 owner key. Vote what the market's rules and the evidence say, as the user instructs; never guess.", true,
      {marketId: marketIdArg,
       outcome: z.enum(['YES', 'NO', 'INVALID']).describe('The outcome the evidence supports under the market rules.'),
       evidenceHash: hex64('evidenceHash').describe("sha256 (64 lowercase hex) of the source's answer the vote rests on.")},
      async a => {
        const r = await markets.resolveVote({marketId: a.marketId as string, outcome: a.outcome as 'YES' | 'NO' | 'INVALID', evidenceHash: a.evidenceHash as string});
        return {status: 'ok', umid: r.umid, marketId: a.marketId, outcome: a.outcome};
      }),

    def('market_dispute', 'Dispute market proposal',
      `Dispute the reporter's proposed outcome on an OPTIMISTIC market inside its challenge window. Posts the market's dispute bond from this identity's collateral, which can be lost if the arbiters uphold the proposal; checked against this key's spending policy first. The ledger requires the identity's stake-100 owner key. ${RESOLUTION_NOTE}`, true,
      {marketId: marketIdArg},
      async a => {
        const read = await readMarket(a.marketId as string);
        if ('status' in read) return read;
        if (!read.market.confirmed) return fail('MARKET_UNCONFIRMED', `Market ${read.market.marketId}'s status was read from a single ledger node; not disputing on it. Try again shortly.`, true);
        const r0 = read.market.resolution;
        if (r0.kind !== 'optimistic') return fail('VALIDATION', 'This market resolves by its resolver set: there is no proposal to dispute. Nothing was signed.');
        if (!r0.proposal) return fail('VALIDATION', 'There is no proposed outcome to dispute yet. Nothing was signed.');
        if (r0.dispute) return fail('VALIDATION', `The proposal is already disputed (by ${r0.dispute.by}). Nothing was signed.`);
        if (Date.now() >= r0.proposal.at + r0.disputeWindowMs) return fail('VALIDATION', `The dispute window closed at ${iso(r0.proposal.at + r0.disputeWindowMs)}. Nothing was signed.`);
        const bond = BigInt(read.market.resolution.disputeBond ?? '0');
        const blocked = await spendRefusal(read.market, bond);
        if (blocked) return blocked;
        const r = await markets.dispute(read.market.marketId);
        return {status: 'ok', umid: r.umid, marketId: read.market.marketId, bond: `${fromRawAmount(bond.toString(), read.col.decimals)} ${read.col.label}`};
      }),

    def('markets_join', 'Join operator markets',
      "Ask an operator (tenant) for access to its markets, or, already holding its record, agree that this identity's activity shows on its scanner: signs a Varnir access message with this identity's key and posts it to the operator's gateway. Speaks for the user to that operator: only on the user's explicit request, with the gateway URL they gave. Answers `pending`, `enrolled` or `eligible`.", true,
      {gatewayUrl: z.string().describe("The operator's tenant gateway, https."), tenantId: hex64('tenantId'),
       operator: z.string().optional().describe('The operator name as its public config shows it; optional.')},
      async a => ({status: 'ok', access: (await markets.joinMarkets({gatewayUrl: a.gatewayUrl as string, tenantId: a.tenantId as string, operator: a.operator as string | undefined})).status})),

    def('markets_leave', 'Leave operator markets',
      "Withdraw the consent markets_join gave an operator (a signed leave posted to its gateway). It does not remove the eligibility record. Only on the user's explicit request.", true,
      {gatewayUrl: z.string().describe("The operator's tenant gateway, https."), tenantId: hex64('tenantId'),
       operator: z.string().optional().describe('The operator name as its public config shows it; optional.')},
      async a => ({status: 'ok', access: (await markets.leaveMarkets({gatewayUrl: a.gatewayUrl as string, tenantId: a.tenantId as string, operator: a.operator as string | undefined})).status})),
  ];
}
