import {z} from 'zod';
import type {VarnirClient, SignedOrder, VarnirTransfer} from '@varnir/chain-client';
import {chainConfig, fromRawAmount, toRawAmount, VarnirError} from '@varnir/chain-client';
import {toToolFailure} from './tool-error.js';
import {samePublicKey} from './key-match.js';
import type {GuardMode} from './guard.js';
import {buildMarketTools} from './markets-tools.js';
import {buildPayInvoiceTool} from './pay-invoice-tool.js';
import {withdrawalBound} from './provider-fee-cap.js';

export interface ToolContext {
  client: VarnirClient;
  identity: string;
  /** The configured VARNIR_NETWORK, stated to the assistant in the server instructions. */
  network: string;
  /** The UNTAGGED on-wire public key — see key-match.ts and Task 3's preamble. */
  publicKeyHex: string;
  mode: GuardMode;
  /**
   * `KeyClassification.reason` from guard.ts's `classifyKey` - the ACTUAL
   * cause this key ended up in `mode` (owner key, a read-only/offledger role,
   * no spend policy, or not attached at all). A write-denial message that
   * guesses among those causes instead of reporting this is liable to name
   * the wrong one - see WRITE_DENIED_MESSAGE's history.
   */
  reason: string;
  /** VARNIR_ALLOW_UNSCOPED_KEY (config.ts): only then may a market write run with a key that has no policy. */
  allowUnscopedKey?: boolean;
  /** VARNIR_MARKETS_OPT_IN_TOOLS (config.ts): registers the bond-posting and operator-access market tools. Default off. */
  marketsOptInTools?: boolean;
  /** VARNIR_PAY_INVOICE_TOOL (config.ts): registers pay_invoice. Default off. */
  payInvoiceTool?: boolean;
  /** Tests only: replaces the live read of the ledger's `payInvoice.enabled` switch (pay-invoice-tool.ts). */
  payInvoiceSwitch?: () => Promise<boolean>;
  /** Tests only: replaces the agreed node read of the invoice document (pay-invoice-tool.ts). */
  readInvoiceDoc?: (invoiceId: string) => Promise<{doc: Record<string, unknown> | null; why: string}>;
  /** VARNIR_MARKETS_TENANT (config.ts): the tenant markets_list browses when no tenantId is given. */
  marketsTenantId?: string | null;
  /** VARNIR_MAX_PROVIDER_FEE_BPS, an INTERIM guard (provider-fee-cap.ts). Absent means its default (300). */
  maxProviderFeeBps?: number;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  /** True for anything that signs. Withheld when the guard degraded to read-only. */
  write: boolean;
  inputSchema: z.ZodRawShape;
  handler(args: Record<string, unknown>): Promise<unknown>;
}

// Generic fallbacks only - guarded() below appends the REAL reason
// (ctx.reason, straight from guard.ts's classifyKey) rather than guessing
// among the several causes that can put a key into read-only or refuse.
// classifyKey has FOUR distinct read-only causes (owner key, a read-only-role
// key, an offledger-role key, or a policy-less key) and a wrong guess here
// once told an assistant its key was "the owner key or has no spend policy"
// when it was actually a role the contracts refuse regardless of policy.
export const WRITE_DENIED_MESSAGE =
  'This server is running read-only, so it will not sign anything. Nothing was attempted.';

export const REFUSE_DENIED_MESSAGE =
  'This server refused to start signing anything: its own key is not attached to the configured identity on the ledger at all, so no write could ever succeed. Nothing was attempted.';

// Amounts are STRING-ONLY on purpose. A JS number serializes very small
// amounts as exponential notation ('1e-7') and very large ones the same way
// ('1e+21'), and both fail toRawAmount's plain-decimal check; a large token
// amount also loses float precision before it ever gets there. A string
// carries the exact decimal digits the ledger will scale.
const leg = z.object({
  chain: z.string().describe("Chain alias ('niles', 'sep', 'tbnb') or ledger code ('TRX-NILE')."),
  token: z.string().optional().describe("The token's L1 contract address; omit for the chain's native asset."),
  amount: z.string().describe("Human decimal amount, as a STRING, e.g. '12.5' - not a JS number."),
});

/** Wrap a handler so a throw becomes a structured failure the assistant can explain. */
function guarded(write: boolean, mode: GuardMode, reason: string, schema: z.ZodRawShape, fn: (a: Record<string, unknown>) => Promise<unknown>) {
  const shape = z.object(schema);
  return async (args: Record<string, unknown>): Promise<unknown> => {
    if (write && mode === 'refuse') {
      // Unreachable in this server's own index.ts today (it exits the process
      // on 'refuse' before buildTools ever runs) - kept as defence-in-depth
      // for any other embedder of buildTools that doesn't do the same.
      return {status: 'error', error: {code: 'REFUSED', message: `${REFUSE_DENIED_MESSAGE} ${reason}`, retryable: false, policy: false}};
    }
    if (write && mode === 'read-only') {
      return {status: 'error', error: {code: 'READ_ONLY', message: `${WRITE_DENIED_MESSAGE} ${reason}`, retryable: false, policy: false}};
    }
    const parsed = shape.safeParse(args);
    if (!parsed.success) {
      const detail = parsed.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
      return {status: 'error', error: {code: 'VALIDATION', message: `Invalid arguments: ${detail}`, retryable: false, policy: false}};
    }
    try {
      return await fn(parsed.data as Record<string, unknown>);
    } catch (e) {
      return {status: 'error', error: toToolFailure(e, write)};
    }
  };
}

/** Best-effort decimals for a chain/token pair, for converting a raw on-ledger integer to a human string. Null when it can't be resolved. */
export async function resolveDecimals(client: VarnirClient, chain: string, token?: string): Promise<number | null> {
  try {
    const {ledgerCode, nativeDecimals} = chainConfig(chain as never);
    if (!token) return nativeDecimals;
    const described = await client.getToken(ledgerCode, token);
    return described?.decimals ?? null;
  } catch {
    return null;
  }
}

/** The provider (tenancy) fee a send's signed transaction carries, as the `send` tool reports it. */
export interface ProviderFeeView {
  /** Smallest units of the asset sent, taken from the account's balance on top of the amount. */
  raw: string;
  /** `raw` in human decimals, or null when the asset's decimals could not be read. */
  amount: string | null;
  decimals: number | null;
  /** The tenancy's fee shard the transaction names, worked out by chain-client from ledger reads only. */
  shardId: string;
  /**
   * The bound signed (the fee the server quoted) for the route the send took: the withdrawal fee on Layer 1, and, once
   * tag-free fees are on (the ledger nodes say so), the transfer fee on the ledger. A higher fee is refused, never
   * charged. Null when none was signed (a ledger transfer while the switch is off, or a quote above the ledger's 3%
   * limit): the ledger's own limit of 3% of the amount applies then.
   */
  signedCap: string | null;
}

/** The send tool's refusal when this account's provider withdrawal fee is above the 3% the server signs. */
export const WITHDRAWAL_FEE_ABOVE_LIMIT =
  "This account's provider charges a withdrawal fee above 3% of the amount, which is more than the ledger allows without a signed bound and more than this server signs. Nothing was signed. Tell the user; the send cannot go out on Layer 1 at this amount.";

/**
 * Whether tag-free fees (`tenantFeeFromIdentity`) are on, as more than half of the ledger nodes serve the switch
 * (chain-client readTagFreeFeesOn, cached a few minutes). Anything that fails is OFF: sign no transfer bound, as before.
 */
async function tagFreeOn(client: VarnirClient): Promise<boolean> {
  try {
    return (await client.readTagFreeFeesOn()) === true;
  } catch {
    return false;
  }
}

/**
 * The `send` tool's path (and REST `send`): chain-client `send()`, on its own route ('auto'), which builds the
 * transaction itself. For an account that is a member of a tenancy it names the member's fee shard (W2) from the
 * sender's id and the tenancy's fee config read off the ledger nodes, with no call to any Varnir-run server for it.
 * Before anything is signed the SERVER reads the provider-fee quote (`quoteTenantFee`); the caller never supplies a cap.
 * The quoted withdrawal fee, when the operator's interim rule allows it (provider-fee-cap.ts), is passed as
 * `maxWithdrawalTenantFee`: chain-client signs it as the bound on the L1 path only and ignores it on every ledger route.
 * The quoted TRANSFER fee is passed as `maxTenantFee` (the bound on the ledger route) ONLY when the ledger nodes say
 * tag-free fees are on (tagFreeOn): with them off a send that settles on the ledger is exactly as before (never the
 * tagged transfer form, which the ledger charges even before the switch-on) whatever the by-address lookup answers.
 * A fee that rose between quote and signing is refused by chain-client, nothing signed. Anything the quote needs that
 * cannot be read (decimals, the amount, the tenancy or its fee config), an account that is not a member, or a quote
 * the rule does not bound: sent exactly as before. With tag-free fees off, chain-client's switch-off retry sends the
 * plain withdrawal, as it did without a bound. (Switch on, a withdrawal fee above 3% and a transfer fee within it: the
 * L1 path takes `maxTenantFee` as its bound, below the withdrawal fee, so chain-client refuses it before signing; with
 * no bound the ledger would refuse it too. That refusal is reworded as WITHDRAWAL_FEE_ABOVE_LIMIT.) The quote, the
 * switch read and the send happen in this one call with no window in between, so there is no second switch read
 * before signing (it would answer from the same cache). Spending policy and co-sign stay the ledger's, unchanged.
 */
export async function sendWithProviderFee(
  client: VarnirClient,
  input: {chain?: string; wallet?: {chain?: string}; to: string; amount: string; token?: string; ref?: string},
  maxProviderFeeBps?: number,
): Promise<{transfer: VarnirTransfer; providerFee: ProviderFeeView | null}> {
  const base = {
    chain: input.chain as never, ...(input.wallet ? {wallet: input.wallet as never} : {}),
    to: input.to, amount: input.amount, token: input.token, ref: input.ref,
  };
  const chain = input.chain ?? input.wallet?.chain;
  const decimals = typeof chain === 'string' ? await resolveDecimals(client, chain, input.token) : null;
  let bound: string | undefined;
  let transferBound: string | undefined;
  if (decimals !== null) {
    try {
      const amountRaw = toRawAmount(input.amount, decimals);
      const quote = await client.quoteTenantFee({amountRaw});
      if (quote) {
        bound = withdrawalBound(quote.withdrawal.fee, amountRaw, maxProviderFeeBps);
        // The transfer fee is bound only once the ledger charges it: a capped transfer is charged even with the switch off.
        if (await tagFreeOn(client)) transferBound = withdrawalBound(quote.transfer.fee, amountRaw, maxProviderFeeBps);
      }
    } catch {
      bound = undefined; // unreadable: send as before, and let the SDK refuse or handle it
      transferBound = undefined;
    }
  }
  let transfer: VarnirTransfer;
  try {
    transfer = await client.send({
      ...base,
      ...(transferBound !== undefined ? {maxTenantFee: transferBound} : {}),
      ...(bound !== undefined ? {maxWithdrawalTenantFee: bound} : {}),
    });
  } catch (e) {
    // Only the case above: the withdrawal fee was left unbound (above 3%) and the L1 path refused it against the
    // transfer bound. Said plainly rather than as "above the <transfer fee> agreed".
    if (bound === undefined && transferBound !== undefined && e instanceof VarnirError && e.code === 'VALIDATION' && /on this withdrawal, above the .* agreed/.test(e.message)) {
      throw new VarnirError('VALIDATION', WITHDRAWAL_FEE_ABOVE_LIMIT);
    }
    throw e;
  }
  // What the signed transaction carries. Null when none: not a member, or the ledger's tag-free switch is off and
  // chain-client sent the plain withdrawal or transfer (no provider fee is charged then).
  const providerFee = transfer.tenant
    ? {
      raw: transfer.tenant.quote.fee, amount: decimals === null ? null : fromRawAmount(transfer.tenant.quote.fee, decimals), decimals,
      shardId: transfer.tenant.shardId,
      signedCap: (transfer.settledOn === 'l1' ? bound ?? transferBound : transferBound) ?? null,
    }
    : null;
  return {transfer, providerFee};
}

/**
 * The `transfer_on_ledger` tool's path (and REST `transferOnLedger`): chain-client `transferOnLedger()`, which tags a
 * member's transfer with its shard itself. Once the ledger nodes say tag-free fees are on (tagFreeOn), the SERVER
 * quotes the member's `transfer` fee (`quoteTenantFee`) and passes it, when the operator's interim rule allows it
 * (provider-fee-cap.ts), as `maxTenantFee`; the caller never supplies a cap. A fee that rose between quote and signing
 * is refused by chain-client, nothing signed. With the switch off, or a quote that cannot be read or is not bound, the
 * transfer is sent exactly as before (no cap: untagged with the switch off; with it on, the ledger's 3% limit).
 */
export async function transferWithProviderFee(
  client: VarnirClient,
  input: Record<string, unknown>,
  maxProviderFeeBps?: number,
): Promise<{transfer: Awaited<ReturnType<VarnirClient['transferOnLedger']>>; providerFee: ProviderFeeView | null}> {
  let cap: string | undefined;
  let decimals: number | null = null;
  if (await tagFreeOn(client)) {
    decimals = typeof input.chain === 'string' ? await resolveDecimals(client, input.chain, typeof input.token === 'string' ? input.token : undefined) : null;
    if (decimals !== null) {
      try {
        const amountRaw = toRawAmount(String(input.amount), decimals);
        const quote = await client.quoteTenantFee({amountRaw});
        if (quote) cap = withdrawalBound(quote.transfer.fee, amountRaw, maxProviderFeeBps);
      } catch {
        cap = undefined; // unreadable: sent as before, the ledger's own 3% limit applies
      }
    }
  }
  const transfer = await client.transferOnLedger({...input, ...(cap !== undefined ? {maxTenantFee: cap} : {})} as never);
  const providerFee = transfer.tenant
    ? {
      raw: transfer.tenant.quote.fee, amount: decimals === null ? null : fromRawAmount(transfer.tenant.quote.fee, decimals), decimals,
      shardId: transfer.tenant.shardId, signedCap: cap ?? null,
    }
    : null;
  return {transfer, providerFee};
}

/**
 * What an assistant is told about this server at connection time, before it
 * sees a single tool.
 *
 * Without this, a client sees `{name: 'varnir'}` and fifteen tools, several
 * of which say "send funds" and "withdrawal", and has to guess whose money
 * this is and who authorised it. The honest guess from that alone is "an
 * unattributed request to move cryptocurrency", and assistants have refused
 * on it - including refusing the READ tools, which sign nothing and change
 * nothing.
 *
 * The fix is context, not softer words. Every safety property below is real
 * and enforced somewhere other than here: the spend policy and the co-sign
 * threshold by the contracts, the read-only degradation by guard.ts, and the
 * inability to self-approve by the simple fact that no confirm/void tool is
 * registered. An assistant that knows them behaves better, not just more
 * willingly - it reports a held transfer correctly instead of calling it
 * sent, and it reads the policy before proposing something the policy will
 * refuse.
 *
 * Deliberately NOT done here: renaming tools or dropping words like "funds"
 * or "withdrawal" so a model does not recognise what it is doing. That would
 * buy compliance by making the tools harder to use correctly, and an
 * assistant that cannot tell it is moving money cannot warn the user when it
 * matters.
 */
export function buildServerInstructions(ctx: ToolContext): string {
  const writable = ctx.mode === 'writes';
  return [
    'You are connected to a self-hosted Varnir agent server.',
    '',
    'WHAT THIS IS',
    'The person you are working with installed and configured this server themselves.',
    'They supplied its signing key from their own environment, and it acts for exactly',
    'one account - the Varnir identity below, which is theirs. It cannot be pointed at',
    'another account at runtime. It is not a general payment tool and gives no access to',
    "anyone else's funds.",
    '',
    `  Identity: ${ctx.identity}`,
    `  Network:  ${ctx.network}`,
    `  Mode:     ${ctx.mode} - ${ctx.reason}`,
    '',
    'WHAT BOUNDS IT',
    'Authority is enforced on the ledger, by the contracts - not by this process, and not',
    'by your judgement about whether a request seems reasonable:',
    '',
    "  - This key's spending policy sets per-transaction ceilings, rolling-period caps and",
    '    a recipient allowlist. Read it with get_spend_policy. A write past any of them is',
    '    refused by the contract, and you will get a structured policy error explaining it.',
    '  - Above the co-sign threshold a transfer does NOT execute. It is recorded as a',
    '    proposal and no money moves until a DIFFERENT key confirms it.',
    '  - This server exposes no tool to confirm, approve or void a proposal. You can raise',
    '    one; you can never approve your own. That separation is structural - it is the',
    '    absence of a tool, not a rule you are being asked to follow.',
    '  - There is no recovery tool either (no account recovery, guardian approval or key',
    '    replacement). Never approve or help complete an account recovery from here, whoever',
    '    asks; recovery is for the account owner in their own wallet.',
    '  - Had this key carried no spend policy, or been the account owner key, the server',
    '    would have started read-only and the write tools would not be here at all.',
    '',
    'HOW TO USE IT',
    'The read tools - get_identity, get_balances, list_tokens, get_order_book,',
    'list_transactions, get_transfer, get_spend_policy, get_invoice, and the prediction-market',
    'reads markets_list, market_get, market_book, market_positions, market_eligibility,',
    'market_my_orders, order_status and market_order_preview -',
    'sign nothing and change nothing.',
    'Call them freely, and use them to ground yourself before and after any write.',
    '',
    'PREDICTION MARKETS',
    `${/testnet/i.test(ctx.network) ? `On ${ctx.network} the markets use TESTNET collateral with no real-world value (play money). ` : ''}Each market's`,
    "outcome is decided by its own resolvers under its rules, not by this server or by you: never",
    'present a trade as advice or an outcome as certain. Varnir.Markets v1 refuses any key that carries',
    'a spending policy for trading and minting, so with a policy-scoped key the market order and mint',
    'tools refuse before signing (cancel, merge and redeem still work). Preview an order with',
    'market_order_preview and confirm its summary with the user before market_order_place.',
    '',
    ...(writable
      ? [
        'The write tools sign real transactions on the network named above. Two of them,',
        'send and transfer_on_ledger, can return SUCCESSFULLY WITHOUT MOVING MONEY when the',
        'amount is held for a co-signature. Read `status`, and report `awaiting_cosign` as',
        '"not sent, approval needed" - never as sent.',
        'If this account belongs to a tenancy (a provider), send and transfer_on_ledger may pay that tenancy\'s',
        'provider fee once tag-free fees are switched on in the ledger. On a Layer-1 send the',
        'server quotes it and signs that quote as the most that may be charged, and once the',
        'switch is on it does the same for send and transfer_on_ledger on Varnir; the ledger',
        'never charges more than 3% of the amount. Report `providerFee` to the user; you',
        'cannot set or raise the bound.',
      ]
      : [
        'The write tools are WITHHELD in this mode, so nothing reachable here can sign.',
        'Explain that to the user if they ask for a transfer, and point them at the reason',
        'given above rather than retrying.',
      ]),
    '',
    ...(ctx.payInvoiceTool && writable
      ? [
        'PAYING AN INVOICE',
        'pay_invoice pays one open Varnir invoice (hub or tenancy) from this account\'s Layer-2 balance. The',
        'operator switched it on; it spends real balance, the spending policy and the ledger decide,',
        'and it can be held (first payment to a merchant) or become a proposal (co-sign) - report',
        'those as "not final", never as paid. Only pay an invoice the user asked you to pay.',
        '',
      ]
      : []),
    'Confirm amount, asset and destination with the user before a write, as you would for',
    'any consequential action they asked for, and do not initiate transfers they did not',
    'ask for. Within those bounds, these tools are the ordinary way to operate this',
    "account, and using them is what the operator connected them for.",
  ].join('\n');
}

export function buildTools(ctx: ToolContext): ToolDef[] {
  const {client, mode, reason} = ctx;

  const def = (
    name: string, title: string, description: string, write: boolean,
    inputSchema: z.ZodRawShape, fn: (a: Record<string, unknown>) => Promise<unknown>,
  ): ToolDef => ({name, title, description, write, inputSchema, handler: guarded(write, mode, reason, inputSchema, fn)});

  return [
    // ---------- reads ----------
    def('get_identity', 'Get identity', 'Read this Varnir identity and its on-ledger stream. Use it to confirm which account you are acting for before doing anything else.', false, {},
      async () => client.getIdentityStream()),

    def('get_balances', 'Get balances',
      "List this identity's Layer-2 balances by network and token. Each entry's `raw` figure is the running total, not what a new trade or transfer could freely use: this identity's own open resting orders may reserve part of it, reflected in that entry's `reserved`/`available` fields. Check `available`, not just the raw total, before proposing a trade or a transfer.", false, {},
      async () => client.getBalances()),

    def('list_tokens', 'List tokens', 'List the tokens the Varnir ledger knows about, with their networks, contract addresses and decimals. Use it to resolve a symbol a user mentions into the contract address the other tools expect.', false, {},
      async () => client.listTokens()),

    def('get_order_book', 'Get order book', 'Read the open exchange order book: every live order with what it gives, what it wants, and its order hash. Use the order hash with fill_order.', false, {},
      async () => client.getOrderBook()),

    def('list_transactions', 'List transactions',
      'List recent transactions for this identity: the value movements it took part in (l2 transfers, each leg of a swap, withdrawals, deposits), from the same activity feed the explorer shows, served through the gateway\'s /transactions route. Always an array from a healthy SDK - no activity is an empty list, not a missing index, and the old non-array fallback shape is gone. A defensive `indexed:false` branch still exists for a degenerate response, but it should never fire.', false,
      {from: z.number().optional().describe('Index to start from.'), limit: z.number().optional().describe('How many to return.')},
      async a => {
        const result = await client.listTransactions({from: a.from as number | undefined, limit: a.limit as number | undefined});
        if (!Array.isArray(result)) {
          return {
            indexed: false, transactions: [],
            note: "The gateway returned a degenerate (non-array) transaction response. This branch is a defensive fallback and should not fire with a healthy SDK - no activity is reported as `indexed: true` with an empty list, not as a missing index.",
          };
        }
        return {indexed: true, transactions: result};
      }),

    def('get_transfer', 'Get transfer',
      "Read one transfer's L1 settlement receipt by the `umid` that `send` or `transfer_on_ledger` returned. The SDK's `getTransfer` returns `null` both when the umid is unknown AND while a submitted transfer is still working its way through the gateway's presign queue - a real transfer's receipt took about two minutes to appear after submission when this was last verified live, so a null result seconds after sending is normal and does NOT mean anything failed. This call does not wait or poll for that - it reports the truth as of right now, so check back again shortly rather than assuming a failure. When a receipt exists, `confirmed.success === false` is also a real, non-error terminal state - Varnir.ConfirmWithdraw writes that for a withdrawal that failed on L1 and was refunded back onto Layer 2, not only for one that went through. LIMITATION: given only a umid, this cannot tell 'still settling' apart from 'held for a treasury co-sign and will never settle without a second key confirming it' - that distinction is only visible in `send`'s/`transfer_on_ledger`'s own return at submission time (its `awaiting_cosign` status and `proposal`), not by looking the umid up afterwards. If the assistant already knows from that earlier response that the transfer was held, trust that over a 'not settled yet' result here.", false,
      {umid: z.string().describe('The umid returned by `send` or `transfer_on_ledger`.')},
      async a => {
        const receipt = await client.getTransfer(a.umid as string);
        if (!receipt) {
          return {
            status: 'not_settled',
            note: "No receipt yet. Real settlement on this network has taken about two minutes end to end, so this alone is not evidence of a problem - check again shortly. It also does not rule out that this transfer is being held for a treasury co-sign, which will never resolve on its own - if send/transfer_on_ledger reported `awaiting_cosign` for this umid, trust that over this result.",
          };
        }
        if (receipt.success === false) {
          return {
            status: 'failed',
            confirmed: receipt.confirmed ?? null,
            note: 'This transfer failed on L1 and was refunded back onto Layer 2 - see `confirmed` for the terminal detail. This is not a "not settled yet" case; it will not resolve differently on a retry.',
          };
        }
        // Receipt.receipt is typed `unknown` (minigate-transport.ts) - it's
        // the gateway's raw broadcast receipt. Verified live shape carries
        // `txid`; narrow it defensively rather than assume the field exists.
        const raw = receipt.receipt as {txid?: unknown} | null | undefined;
        return {
          status: 'settled',
          txid: typeof raw?.txid === 'string' ? raw.txid : null,
          gasFee: receipt.confirmed?.gasFee ?? null,
          confirmed: receipt.confirmed ?? null,
        };
      }),

    def('get_spend_policy', 'Get spend policy',
      "Read the on-ledger spending policy that bounds THIS key: per-transaction ceilings, rolling-period caps, the recipient allowlist and the co-sign threshold. Explain these limits to the user when a write is refused. If `keyFound` is false, this key's policy could not be read at all - that is NOT the same as having no limits, and writes should be treated as unverified. Note this reports the LIMITS, not how much remains - remaining allowance is not readable yet.", false, {},
      async () => {
        const keys = await client.listLedgerKeys();
        const mine = keys.find(k => samePublicKey(k.publicKey, ctx.publicKeyHex));
        if (!mine) {
          return {
            identity: ctx.identity,
            mode: ctx.mode,
            keyFound: false,
            role: null,
            scopes: [],
            policy: null,
            note: "This server's own key was not found among this identity's ledger authorities, so its policy is UNKNOWN - this does not mean it has no spending limits.",
          };
        }
        return {
          identity: ctx.identity,
          mode: ctx.mode,
          keyFound: true,
          role: mine.role,
          scopes: mine.scopes,
          policy: mine.policy,
          note: 'These are the configured limits. Remaining allowance against a rolling-period cap is not readable through the SDK yet.',
        };
      }),

    def('get_invoice', 'Get invoice',
      "Read one of this identity's invoices by the id create_invoice returned: its amount, currency, wallets and whether it has been paid (`paid`, `paidAmount`). Use it to check an invoice's status rather than assuming a payment arrived.", false,
      {id: z.string().describe('The invoice id from create_invoice.')},
      async a => {
        const invoice = await client.getInvoice(a.id as string);
        return invoice ? {status: 'ok', invoice} : {status: 'not_found', note: `No invoice ${String(a.id)} belongs to this identity.`};
      }),

    // ---------- writes ----------
    def('create_invoice', 'Create invoice',
      "Create an invoice on the ledger (Varnir.Invoices) and get its hosted payment page URL to give the payer. One invoice is paid to ONE wallet in one asset: give `chain` (a wallet this identity already owns there is reused, or one is claimed when none can take it) or `walletId`; `newWallet: true` always claims a fresh address. The same address carries invoice after invoice: a second open invoice for the same amount and asset on a wallet is refused (the error's nextFreeAmount names the free one) unless onAmountTaken is 'nextFree', in which case the returned `amount` is what the payer must pay. Only the identity's OWN owner key may create a ledger invoice: a scoped agent key is refused with NOT_OWNER. For a call you may need to retry, pass fixedExpireAt (ms, a few minutes ahead, unique per invoice) and call again with the SAME arguments after NODE_UNREACHABLE or OUTCOME_UNKNOWN: the first invoice is found instead of a second one made. Nothing moves: an invoice only asks to be paid. Refused with PLAN_LIMIT when the account already has as many pending invoices as its plan allows.", true,
      {name: z.string().min(1).describe('What the invoice is for, shown to the payer.'),
       amount: z.string().describe("Human decimal amount, as a STRING, e.g. '100' - not a JS number."),
       chain: z.string().optional().describe("Chain alias, e.g. 'niles' or 'sep'. Give this or walletId."),
       walletId: z.string().optional().describe('A wallet of this identity to pay into (its 64-hex stream id).'),
       currency: z.string().optional().describe("'native' (the chain's own coin, the default), a token symbol such as 'USDT', or the token's address."),
       newWallet: z.boolean().optional().describe('Always claim a fresh wallet for this invoice (counts towards the plan\'s wallet allowance).'),
       expiresIn: z.number().int().positive().optional().describe('How long the invoice stays open, in seconds (default 30 days less an hour).'),
       onAmountTaken: z.enum(['refuse', 'nextFree']).optional().describe("'refuse' (default) or 'nextFree' when this amount is already open on the wallet."),
       fixedExpireAt: z.number().int().optional().describe('The retry token: ms since the epoch, a few minutes ahead (at most 30), unique per invoice.'),
       description: z.string().optional().describe('Optional longer description.'),
       reference: z.string().optional().describe('Your own unique id for this invoice.'),
       callbackUrl: z.string().optional().describe('HTTPS webhook called when the invoice is paid.')},
      async a => {
        const invoice = await client.createInvoice({
          name: a.name as string, amount: a.amount as string,
          chain: a.chain as never, walletId: a.walletId as string | undefined,
          currency: a.currency as string | undefined,
          newWallet: a.newWallet as boolean | undefined,
          expiresIn: a.expiresIn as number | undefined,
          onAmountTaken: a.onAmountTaken as 'refuse' | 'nextFree' | undefined,
          fixedExpireAt: a.fixedExpireAt as number | undefined,
          description: a.description as string | undefined,
          reference: a.reference as string | undefined,
          callbackUrl: a.callbackUrl as string | undefined,
        });
        return {status: 'ok', ...invoice};
      }),

    def('create_order', 'Create order',
      'Create and post a signed exchange order: you give one asset and want another, at the rate implied by the two amounts. Returns the order hash. This only signs the order and posts it to the off-ledger order book - nothing moves and no spending-policy check runs yet. The give-leg policy check happens only when a taker fills it, so an order over this key\'s spending policy will rest on the book and simply never settle rather than being refused up front. Refused with PLAN_LIMIT when the account already has as many open orders as its plan allows; say so plainly.', true,
      {give: leg, want: leg, expireMs: z.number().optional().describe('Absolute ms-since-epoch expiry. Defaults to one hour out.')},
      async a => {
        const signed = await client.createOrder({
          give: a.give as never, want: a.want as never,
          expireMs: (a.expireMs as number | undefined) ?? Date.now() + 3_600_000,
        });
        await client.postOrder(signed);
        return {status: 'ok', orderHash: signed.orderHash, order: signed.order};
      }),

    def('fill_order', 'Fill order',
      'Fill an existing order from the book by its order hash, in whole or in part. Refused if your side of the swap exceeds this key\'s spending policy.', true,
      {orderHash: z.string().describe('The order hash from get_order_book.'),
       fillAmount: z.string().optional().describe('Partial fill amount; omit to fill entirely.'),
       minReceive: z.string().optional().describe('Minimum you will accept, as slippage protection.')},
      async a => {
        const book = await client.getOrderBook();
        const entry = book.find(e => e.orderHash === a.orderHash);
        if (!entry || !entry.sig) {
          return {status: 'error', error: {code: 'NOT_FOUND', message: `No open order with hash ${String(a.orderHash)} is in the book. Re-read get_order_book; it may have been filled or cancelled.`, retryable: false, policy: false}};
        }
        const signed = {order: entry.order, sig: entry.sig, orderHash: entry.orderHash} as SignedOrder;
        const r = await client.fillOrder(signed, {
          fillAmount: a.fillAmount as string | undefined,
          minReceive: a.minReceive as string | undefined,
        });
        return {status: 'ok', umid: r.umid};
      }),

    def('market_order', 'Market order',
      "Spend a given asset to buy another at whatever the book currently offers, within a slippage bound. Use when the user wants to trade now rather than post a price. Filling only PART of the amount is a normal v1 outcome, not an error - always read `status` and `unfilledGive` rather than assuming a full fill. When NOTHING can be filled at all, this returns an error explaining why (no crossing liquidity, the book raced you, etc.) - read the error, do not treat it as a completed no-op. Amounts are reported as human decimal strings where this identity's token registry can resolve the asset's decimals; when it cannot, only the raw smallest-unit integer is available and `decimals` is null.", true,
      {give: leg, wantAsset: z.object({network: z.string(), token: z.string().optional()}),
       maxSlippageBps: z.number().optional().describe('Max slippage in basis points; 100 = 1%.')},
      async a => {
        const give = a.give as {chain: string; token?: string; amount: string};
        const wantAsset = a.wantAsset as {network: string; token?: string};
        const r = await client.marketOrder({
          give: give as never, wantAsset: wantAsset as never,
          maxSlippageBps: a.maxSlippageBps as number | undefined,
        });
        const giveDecimals = await resolveDecimals(client, give.chain, give.token);
        const wantDecimals = await resolveDecimals(client, wantAsset.network, wantAsset.token);
        const view = (raw: string, decimals: number | null) => ({
          raw, decimals, amount: decimals === null ? null : fromRawAmount(raw, decimals),
        });
        // marketOrder() has no return path that produces an empty `fills` today
        // - every zero-fill case throws instead (no crossing liquidity, raced
        // out, unsigned, or dust-indivisible; see orders.test.ts), so 'error'
        // is what an assistant actually sees for a true zero fill. This branch
        // is defence-in-depth only, for MarketOrderResult's own documented "0
        // or 1 entries" contract should a future SDK version return one.
        const status = r.fills.length === 0 ? 'unfilled' : r.unfilledGive !== '0' ? 'partial' : 'ok';
        return {
          status,
          fills: r.fills,
          give: view(r.spentGive, giveDecimals),
          want: view(r.receivedWant, wantDecimals),
          unfilledGive: view(r.unfilledGive, giveDecimals),
        };
      }),

    def('cancel_order', 'Cancel order', 'Cancel one of this identity\'s own open EXCHANGE orders by its order hash. A prediction-market order is refused here: cancel it with market_order_cancel.', true,
      {orderHash: z.string().describe('The order hash to cancel.')},
      async a => {
        try {
          return {status: 'ok', umid: (await client.cancelOrder(a.orderHash as string)).umid};
        } catch (e) {
          // The SDK's refusal names its own method; tell the assistant the tool to use instead.
          if (e instanceof VarnirError && e.code === 'VALIDATION' && /prediction-market order/.test(e.message)) {
            return {status: 'error', error: {code: 'VALIDATION', message: `Order ${String(a.orderHash)} is a prediction-market order, not an exchange order: cancel it with market_order_cancel. Nothing was cancelled.`, retryable: false, policy: false}};
          }
          throw e;
        }
      }),

    def('send', 'Send / withdraw',
      "Send funds out to a Layer-1 address - a withdrawal. IMPORTANT: this can succeed WITHOUT moving money if the amount is over this key's co-sign threshold or a treasury limit; read the returned `status` before telling the user anything. Refused outright if it breaks a per-transaction or period cap. An identical payment (same recipient, asset, amount and ref) within 10 minutes is refused with REPEAT_PAYMENT naming the earlier payment - that usually means it already went through; report it, do not retry. OUTCOME_UNKNOWN means it COMMITTED (`committedUmid`) but the result was not readable yet: tell the user it may have gone through and confirm before any retry - never resend. PROVIDER FEE: if this account belongs to a tenancy (a provider), a withdrawal may pay that tenancy's fee, taken from the balance on top of the amount, once tag-free fees are switched on in the ledger (until then none is charged). On a send that goes out on Layer 1 the server quotes the fee itself before signing and signs that quote as the most that may be charged, and once tag-free fees are on it does the same for a send that settles on Varnir; you cannot set or raise it. The result's `providerFee` (null when none was carried) gives it in smallest units (`raw`) and decimals (`amount`); tell the user. The ledger never charges more than 3% of the amount. If the fee rose between the quote and signing, the send is refused (VALIDATION, 'above the ... agreed') with nothing signed: tell the user the new fee and ask before sending again.", true,
      {chain: z.string().describe("Chain alias ('niles', 'sep', 'tbnb')."),
       to: z.string().describe('The Layer-1 recipient address.'),
       amount: z.string().describe("Human decimal amount, as a STRING, e.g. '0.01' - not a JS number."),
       token: z.string().optional().describe("The token's L1 contract address; omit for the native asset."),
       ref: z.string().min(1).max(256).optional().describe("Payment reference, e.g. an invoice id or a schedule slot like 'rent-2026-10'. The ledger refuses an identical payment within 10 minutes; a recurring or scheduled payment MUST pass a distinct ref per occurrence.")},
      async a => {
        // No maxTenantFee input on purpose: the server quotes the provider fee and signs that, never a cap the model picks.
        const {transfer: t, providerFee} = await sendWithProviderFee(client, {
          chain: a.chain as string, to: a.to as string, amount: a.amount as string, token: a.token as string | undefined,
          ref: a.ref as string | undefined,
        }, ctx.maxProviderFeeBps);
        // send() does NOT throw POLICY_COSIGN_REQUIRED. A held transfer is a
        // SUCCESS carrying a proposal. Reporting it as sent would be a lie.
        if (t.proposal) {
          return {
            status: 'awaiting_cosign', umid: t.umid, proposal: t.proposal, providerFee,
            message: 'The transaction was recorded but NO MONEY HAS MOVED. It is over this key\'s co-sign threshold or a treasury limit, so it is held as a proposal until a co-signing key confirms it. Tell the user their funds have NOT been sent and that approval is needed.',
          };
        }
        return {status: 'sent', umid: t.umid, providerFee};
      }),

    def('transfer_on_ledger', 'Transfer on Varnir',
      "Transfer funds to another Varnir identity on Layer 2 - instant and gas-free, staying inside Varnir. Use this instead of `send` when the recipient is a Varnir identity rather than a Layer-1 address. IMPORTANT: like `send`, this can succeed WITHOUT moving money if the amount is over this key's co-sign threshold or a treasury limit; read the returned `status` before telling the user anything. An identical payment (same recipient, asset, amount and ref) within 10 minutes is refused with REPEAT_PAYMENT naming the earlier payment - that usually means it already went through; report it, do not retry. OUTCOME_UNKNOWN means it COMMITTED (`committedUmid`) but the result was not readable yet: tell the user it may have gone through and confirm before any retry - never resend. PROVIDER FEE: if this account belongs to a tenancy (a provider), a transfer pays that tenancy's fee, taken from the balance on top of the amount, once tag-free fees are switched on in the ledger (until then none is charged). Then the server quotes the fee itself before signing and signs that quote as the most that may be charged; you cannot set or raise it. When one was carried the result has `providerFee` (smallest units `raw`, decimals `amount`); tell the user. The ledger never charges more than 3% of the amount. If the fee rose between the quote and signing, the transfer is refused (VALIDATION) with nothing signed: tell the user the new fee and ask before sending again.", true,
      {to: z.string().describe('The recipient Varnir IDENTITY (not an L1 address).'),
       chain: z.string().describe("Which chain's pooled balance to move."),
       amount: z.string().describe("Human decimal amount, as a STRING, e.g. '12.5' - not a JS number."),
       token: z.string().optional().describe("The token's L1 contract address; omit for the native asset."),
       ref: z.string().min(1).max(256).optional().describe("Payment reference, e.g. an invoice id or a schedule slot like 'rent-2026-10'. The ledger refuses an identical payment within 10 minutes; a recurring or scheduled payment MUST pass a distinct ref per occurrence.")},
      async a => {
        // No maxTenantFee input on purpose: once tag-free fees are on the server quotes the provider fee and signs that.
        const {transfer: t, providerFee} = await transferWithProviderFee(client, {
          to: a.to as string, chain: a.chain as string,
          amount: a.amount as string, token: a.token as string | undefined,
          ref: a.ref as string | undefined,
        }, ctx.maxProviderFeeBps);
        // Reported only when the signed transaction carried a provider fee (never while tag-free fees are off).
        const fee = providerFee ? {providerFee} : {};
        // Mirrors send(): a treasury-gated transfer succeeds without moving
        // anything and comes back carrying a proposal instead of throwing.
        if (t.proposal) {
          return {
            status: 'awaiting_cosign', umid: t.umid, proposal: t.proposal, ...fee,
            message: 'The transfer was recorded but NO MONEY HAS MOVED. It is over this key\'s co-sign threshold or a treasury limit, so it is held as a proposal until a co-signing key confirms it. Tell the user their funds have NOT moved and that approval is needed.',
          };
        }
        return {status: 'ok', umid: t.umid, ...fee};
      }),

    // ---------- prediction markets (markets-tools.ts) ----------
    ...buildMarketTools(ctx, def),

    // ---------- pay an invoice from the balance (pay-invoice-tool.ts; off unless VARNIR_PAY_INVOICE_TOOL=on) ----------
    ...(ctx.payInvoiceTool && ctx.mode === 'writes' ? [buildPayInvoiceTool(ctx, def)] : []),
  ];
}
