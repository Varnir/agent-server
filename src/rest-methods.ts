import type {VarnirClient} from '@varnir/chain-client';
import {sendWithProviderFee, transferWithProviderFee} from './tools.js';

/**
 * The REST surface, as an explicit table rather than reflection over the
 * client. Reflection plus a denylist would auto-expose anything added to the
 * SDK later - including future key-management methods - so the denylist would
 * silently stop being complete. This is broad but closed by default: a new SDK
 * method appears here only when someone adds it deliberately.
 *
 * addKey, removeKey and setApprovalThreshold are absent on purpose and must
 * stay absent. Nothing reachable from an assistant may widen that assistant's
 * own authority. (The SDK's registerApiKey/revokeApiKey were removed outright
 * when the off-ledger API key store was retired - there is no longer anything to
 * exclude, and the rule now covers the ledger key methods that replaced them.)
 *
 * confirmTransfer and listPendingApprovals are ALSO absent on purpose, for the
 * same reason even though they don't look like key management: a `verifier`
 * or `dual` key (both stake 80) can hit the co-sign band on a proposal it did
 * not itself raise, which the contract (Varnir.CryptoTransfer.ts) treats as a
 * genuine co-sign confirmation and releases WITHOUT re-checking that key's own
 * spend policy - policy checking happens only when the proposal is raised.
 * Exposing listPendingApprovals to enumerate held proposals plus
 * confirmTransfer to release any one of them lets an agent key escape its own
 * per-tx ceiling, period cap and allowlist: exactly the authority a co-sign
 * threshold exists to withhold. Neither has an MCP tool sibling, so removing
 * both from REST regresses nothing. Must stay absent.
 */
export interface RestMethod {
  name: string;
  write: boolean;
  /** Served only when VARNIR_MARKETS_OPT_IN_TOOLS is on (config.ts), like the MCP tools it mirrors. */
  optIn?: true;
  /** `server`: the operator's settings a method needs (VARNIR_MAX_PROVIDER_FEE_BPS for `send` and `transferOnLedger`); absent means its default. */
  call(client: VarnirClient, body: Record<string, unknown>, server?: {maxProviderFeeBps: number}): Promise<unknown>;
}

const b = <T>(v: unknown) => v as T;

export const REST_METHODS: RestMethod[] = [
  // ---- identity / registry (read) ----
  {name: 'getIdentityStream', write: false, call: c => c.getIdentityStream()},
  {name: 'identityExists', write: false, call: (c, o) => c.identityExists(b<string>(o.identity))},
  {name: 'listTokens', write: false, call: c => c.listTokens()},
  {name: 'getToken', write: false, call: (c, o) => c.getToken(b<string>(o.network), b<string>(o.address))},

  // ---- wallets / balances (read) ----
  // listWallets is the non-mutating way to enumerate wallets; getWallet is
  // NOT here - see the money-movement section below for why.
  {name: 'listWallets', write: false, call: c => c.listWallets()},
  {name: 'getBalances', write: false, call: c => c.getBalances()},
  {name: 'getWalletL1Balances', write: false, call: (c, o) => c.getWalletL1Balances(b<never>(o.chain))},
  {name: 'getDeposit', write: false, call: (c, o) => c.getDeposit(b<never>(o.chain), b<string>(o.txHash))},

  // ---- transactions (read) ----
  {name: 'listTransactions', write: false, call: (c, o) => c.listTransactions(b<never>(o))},
  {name: 'getTransfer', write: false, call: (c, o) => c.getTransfer(b<string>(o.umid))},
  {name: 'getTransferProposal', write: false, call: (c, o) => c.getTransferProposal(b<string>(o.id))},
  // listPendingApprovals is deliberately absent - see the file preamble.

  // ---- exchange (read) ----
  {name: 'getOrderBook', write: false, call: c => c.getOrderBook()},

  // ---- invoices (read) ----
  {name: 'listInvoices', write: false, call: c => c.listInvoices()},
  {name: 'getInvoice', write: false, call: (c, o) => c.getInvoice(b<string>(o.id))},

  // ---- keys: READ ONLY. Mutation is deliberately absent. ----
  {name: 'listLedgerKeys', write: false, call: c => c.listLedgerKeys()},

  // ---- webhooks ----
  // write: true although it only reads - it returns the owner's HMAC signing
  // secret, and anyone holding that can forge "confirmed" deposit callbacks
  // to the merchant. A read-only deployment (VARNIR_HTTP_API_WRITES=off, or a
  // reads-mode guard) must not hand it out.
  {name: 'getWebhookSettings', write: true, call: c => c.getWebhookSettings()},
  {name: 'setWebhookUrl', write: true, call: (c, o) => c.setWebhookUrl(b<string>(o.callbackUrl))},
  {name: 'deleteWebhookUrl', write: true, call: c => c.deleteWebhookUrl()},

  // ---- money movement (write) ----
  {name: 'createWallet', write: true, call: (c, o) => c.createWallet(b<never>(o.chain), b<never>(o.options))},
  // getWallet LOOKS like a read - it is not. When this identity has no
  // wallet yet on the chain, it falls through to createWallet: claims a
  // pregenerated L1 wallet from the pool and signs a Varnir.AssignOwner
  // transaction to establish ownership. That is a ledger-mutating write on
  // its first call for a chain, regardless of what the name suggests - do
  // not reclassify this back to write: false.
  {name: 'getWallet', write: true, call: (c, o) => c.getWallet(b<never>(o.chain), b<never>(o.options))},
  {
    name: 'send',
    write: true,
    call: async (c, o, server) => {
      // A chain is all send() needs. Both are passed through as posted, so a
      // posted wallet on a different chain hits the SDK's own mismatch check.
      // The same path as the MCP `send` tool (tools.ts sendWithProviderFee): the
      // server quotes the provider fee and passes it as the withdrawal-only
      // bound (signed on the L1 path only). A posted maxTenantFee,
      // maxWithdrawalTenantFee or settlement is not read.
      return (await sendWithProviderFee(c, {
        chain: b<string>(o.chain), wallet: b<{chain?: string} | undefined>(o.wallet), to: b<string>(o.to),
        amount: b<string>(o.amount), token: b<string | undefined>(o.token),
        ref: b<string | undefined>(o.ref),
      }, server?.maxProviderFeeBps)).transfer;
    },
  },
  {
    name: 'transferOnLedger',
    write: true,
    call: async (c, o, server) => {
      // A posted `repeat` must never reach the SDK from this server: its key
      // is never the owner, so the ledger would refuse it anyway, but drop it
      // here rather than rely on that refusal. `maxTenantFee` and `tenant` are
      // dropped too: a capped or tenancy-named transfer is the tagged form,
      // which the ledger charges a tenancy fee on even before the tag-free
      // switch-on, and the caller must not name another tenancy or its own cap.
      // The same path as the MCP `transfer_on_ledger` tool (tools.ts
      // transferWithProviderFee): once the ledger nodes say tag-free fees are
      // on, the server quotes the transfer fee and signs it as the cap itself.
      const {repeat: _dropped, maxTenantFee: _cap, tenant: _tenant, ...rest} = b<Record<string, unknown>>(o) ?? {};
      return (await transferWithProviderFee(c, rest, server?.maxProviderFeeBps)).transfer;
    },
  },
  // confirmTransfer is deliberately absent - see the file preamble. It also
  // has no `approve`/reject parameter on the SDK; a caller trying to decline
  // a held transfer over this method would have released it instead.

  // ---- exchange (write) ----
  {name: 'createOrder', write: true, call: (c, o) => c.createOrder(b<never>(o))},
  {name: 'postOrder', write: true, call: (c, o) => c.postOrder(b<never>(o.signed))},
  {name: 'fillOrder', write: true, call: (c, o) => c.fillOrder(b<never>(o.signed), b<never>(o.opts))},
  {name: 'marketOrder', write: true, call: (c, o) => c.marketOrder(b<never>(o))},
  {name: 'cancelOrder', write: true, call: (c, o) => c.cancelOrder(b<string>(o.orderHash))},

  // ---- invoices (write) ----
  {name: 'createInvoice', write: true, call: (c, o) => c.createInvoice(b<never>(o))},

  // ---- prediction markets (client.markets) ----
  // Pass-through, like the exchange methods above: the SDK checks what the gateway and Varnir.Markets would refuse
  // before signing, and the contract refuses any key carrying a spending policy for trading and minting. The MCP
  // tools add the server's own pre-checks (markets-tools.ts); these do not. signOrder/postOrder are not mapped:
  // placeOrder is the one way to post. getTrades is left out (one gateway's memory; the MCP tools do not use it).
  {name: 'markets.listMarkets', write: false, call: (c, o) => c.markets.listMarkets(b<string>(o.tenantId))},
  {name: 'markets.getMarket', write: false, call: (c, o) => c.markets.getMarket(b<string>(o.marketId))},
  {name: 'markets.getOrderBook', write: false, call: (c, o) => c.markets.getOrderBook(b<string>(o.marketId))},
  {name: 'markets.getDepth', write: false, call: (c, o) => c.markets.getDepth(b<string>(o.marketId))},
  {name: 'markets.getPosition', write: false, call: (c, o) => c.markets.getPosition(b<string>(o.marketId))},
  {name: 'markets.listPositions', write: false, call: c => c.markets.listPositions()},
  {name: 'markets.getEligibility', write: false, call: (c, o) => c.markets.getEligibility(b<string>(o.tenantId), {marketId: b<string | undefined>(o.marketId)})},
  {name: 'markets.listMyOrders', write: false, call: (c, o) => c.markets.listMyOrders(b<string>(o.marketId))},
  {name: 'markets.getOrderStatus', write: false, call: (c, o) => c.markets.getOrderStatus(b<string>(o.orderHash))},
  {name: 'markets.placeOrder', write: true, call: (c, o) => c.markets.placeOrder(b<never>(o))},
  {name: 'markets.cancelOrder', write: true, call: (c, o) => c.markets.cancelOrder(b<string>(o.orderHash))},
  {name: 'markets.mintPair', write: true, call: (c, o) => c.markets.mintPair({marketId: b<string>(o.marketId), amount: b<string>(o.amount)})},
  {name: 'markets.mergePair', write: true, call: (c, o) => c.markets.mergePair({marketId: b<string>(o.marketId), amount: b<string>(o.amount)})},
  {name: 'markets.redeem', write: true, call: (c, o) => c.markets.redeem(b<string>(o.marketId))},
  // Opt-in: they post a bond or speak for the user to an operator.
  {name: 'markets.resolveVote', write: true, optIn: true, call: (c, o) => c.markets.resolveVote({marketId: b<string>(o.marketId), outcome: b<never>(o.outcome), evidenceHash: b<string>(o.evidenceHash)})},
  {name: 'markets.dispute', write: true, optIn: true, call: (c, o) => c.markets.dispute(b<string>(o.marketId))},
  {name: 'markets.joinMarkets', write: true, optIn: true, call: (c, o) => c.markets.joinMarkets({gatewayUrl: b<string>(o.gatewayUrl), tenantId: b<string>(o.tenantId), operator: b<string | undefined>(o.operator)})},
  {name: 'markets.leaveMarkets', write: true, optIn: true, call: (c, o) => c.markets.leaveMarkets({gatewayUrl: b<string>(o.gatewayUrl), tenantId: b<string>(o.tenantId), operator: b<string | undefined>(o.operator)})},
];
