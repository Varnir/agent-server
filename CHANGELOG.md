# Changelog

All notable changes to `@varnir/agent-server`.

## Unreleased

### Changed: a write that no node answered is `OUTCOME_UNKNOWN`

- For write tools and REST write methods, `NODE_UNREACHABLE` is now reported as `OUTCOME_UNKNOWN`, `retryable: false`
  (HTTP 409, was 503). It was `retryable: true`, but the write may have reached the ledger and a second call signs a new
  transaction, so an assistant that retried could pay twice. Reads are unchanged, and so are the
  market tools when a read made before signing fails.
- When the call had already claimed a wallet, the failure carries `walletId`, and the message says to use that wallet instead of
  "may or may not have reached the ledger".

### Security: deploy templates, container and docs

- The AWS and Azure templates have no default container image. They named a Docker Hub image that Varnir never published.
  You must now give an image you built; the AWS template accepts it by digest only. If a container started from the old
  default, that image was not ours: stop it, and revoke the agent key and the token it received.
- The AWS template serves the MCP endpoint over HTTPS only: a new `AcmCertificateArn` parameter, an HTTPS listener on
  443 (TLS 1.2+ policy), port 80 only redirects and is closed in the security group. The output is now the load
  balancer's DNS name, to point your own domain at.
- `deploy/README.md` explains that the Cloud Run Button stores the key as a plain environment variable, and gives the
  `gcloud run deploy --set-secrets` route that keeps it in Secret Manager.
- The Dockerfile runs the server as the unprivileged `node` user.
- `.gitignore` ignores every `.env` file except the `*.example` templates.
- README: a "Security model" section (the assistant's confirmation is advice; the on-ledger policy and co-sign holds
  are the limit).
- `test/deploy-templates.test.ts` checks the templates and the Dockerfile for these settings.

## 0.8.0 - 2026-12-04

Published to npm with `@varnir/chain-client` 0.11.0 (pinned exactly). 0.7.0 is the previous published version.

### Changed: `pay_invoice` for policy-key and co-sign members (M-B)

- Depends on `@varnir/chain-client` 0.11.0 (was 0.10.0). The server's key normally carries a spending policy (writes are
  refused without one unless the operator allows an unscoped key), so as a tenancy member its `pay_invoice` (off unless `VARNIR_PAY_INVOICE_TOOL=on`, and refused while the ledger's `payInvoice` switch
  is off) was refused before signing under 0.10.0. With 0.11.0, once tag-free tenancy fees are ON (chain-client's
  `readTagFreeFeesOn`, read fresh before signing; any failure reads OFF), such a payment is signed and the ledger
  checks the key's policy against the amount plus `payerFee`; a payment over the co-sign threshold comes back as
  `awaiting_cosign` with `payerFee` held from the balance until a co-signer confirms it (returned if it is voided or
  expires). With the switch OFF it is refused before signing, exactly as in 0.7.0. The switch is OFF on testnet on
  2026-12-04. Not yet proven live.
- `pay_invoice`'s tool description and source comments say so; no other source change since 0.7.0.

## 0.7.0 - 2026-12-03

Published to npm with `@varnir/chain-client` 0.10.0 (pinned exactly). 0.6.0 is the
previous published version; the notes below cover everything since it.

### Added

- `pay_invoice` (MCP): pays one open hub invoice from the account's balance through chain-client `payInvoice`. Off unless
  `VARNIR_PAY_INVOICE_TOOL=on`; refused while the ledger's `payInvoice` switch is off; checks the key's spending policy
  before signing; reports `held` and `awaiting_cosign` outcomes instead of `paid`. Not yet proven live.

- `VARNIR_MAX_PROVIDER_FEE_BPS` (accepts only `300`, the default and the ledger's own limit): an INTERIM operator
  setting, expected to be removed, on the provider (tenancy) fee one send signs as a bound: the withdrawal fee on
  `send`, and, once tag-free fees are on, the transfer fee on `send` and `transfer_on_ledger` (below). A quote above it
  is sent with no bound, as before (never refused), so nothing changes for a member while tag-free fees are off.
  Whether to allow a lower value is a switch-on decision; until then a lower value is refused at start-up. All of it is
  in `src/provider-fee-cap.ts`.

- The tag-free fee gate (transfer fee). The server reads whether tag-free fees are on through chain-client's new
  `readTagFreeFeesOn` (ON only when more than half of the ledger nodes serve the switch on; cached two minutes, a read
  no node answered is OFF and cached 30 seconds; any failure is OFF). With the switch OFF nothing changes: no transfer
  quote, no cap, never the tagged transfer form. With it ON:
  - `send` (MCP and REST) also passes the quoted TRANSFER fee as `maxTenantFee`, the bound on the ledger route, so a
    fee that rose before signing is refused there too.
  - `transfer_on_ledger` (MCP) and REST `transferOnLedger` quote the member's transfer fee (`quoteTenantFee`) and sign
    it as `maxTenantFee` (the caller still cannot pass a cap). The MCP result carries `providerFee` only when the
    transaction carried a fee.
  - `WITHDRAWAL_FEE_ABOVE_LIMIT`: a `send` whose provider withdrawal fee is above 3% (so left unbound) but whose
    transfer fee is bound, and which goes out on Layer 1, is refused by chain-client before signing; the server words
    that refusal plainly as a `VALIDATION` error. Nothing is signed.
  - The tool descriptions and server instructions say `send` and `transfer_on_ledger` may pay the provider fee once
    the switch is on.

### Changed

- `send` (MCP and REST) and a tenancy member's L1 withdrawal (W2): the send still goes through chain-client `send()`,
  which names the member's fee shard from ledger reads only, on its own route (`auto`, unchanged). Before signing, the
  server now reads the provider-fee quote itself (`quoteTenantFee`) and passes the quoted withdrawal fee as
  chain-client's new withdrawal-only bound `maxWithdrawalTenantFee`: signed on the Layer-1 path (a fee that rises
  before signing is refused, not charged), ignored on every ledger route (never the tagged transfer form). For an
  account that is not a member, a quote above 3% of the amount, or a quote that cannot be read, it sends exactly as
  before. The MCP result adds `providerFee` (null when no fee is carried). Neither surface takes a caller's `maxTenantFee`, `settlement` or `tenant`; REST
  `transferOnLedger` now drops a posted `maxTenantFee` and `tenant` (a capped or tenancy-named transfer is the tagged
  form, charged even before the tag-free switch-on). The `send` description, the server instructions and
  `pay_invoice`'s description say a member may pay a provider fee once tag-free fees are switched on, and that the
  assistant cannot raise the limit. The server instructions also state that there is no recovery tool and that an
  assistant must never approve a recovery.
- `pay_invoice` (MCP) pays tenancy invoices and tenancy members (tenancy plan stage F). It asks the SDK for a quote
  (`quotePayInvoice`, with this key) and pays with `maxPayerFee` set to the quoted fee, so a fee that rises before
  signing is `PRICE_TOO_HIGH`. A member of the invoice's own tenancy is tagged automatically; a member of another passes
  `tenant: {id}` (a clear `VALIDATION` refusal without it). New optional inputs `tenant` and `maxPayerFee` (refuses a
  fee above it). The result adds `serviceFee`, `payerFee` and `shardIds`, and `invoice.kind`. Co-sign, treasury,
  spending-policy-tagged and live-signing (`TENANT_NEEDS_GATEWAY`) payments that name a tenancy, and revoked or
  suspended tenancies, are still refused before signing, with the SDK's words. An untagged hub-invoice payment may
  still become an `awaiting_cosign` proposal. Not yet proven live.
- `create_invoice` (MCP) and `createInvoice` (REST) create the invoice ON THE LEDGER (chain-client's new
  `createInvoice`): one wallet (`chain`, `walletId` or `newWallet`), one asset (`currency`: native, a symbol or an
  address), `expiresIn`, `onAmountTaken` ('refuse' or 'nextFree') and the retry token `fixedExpireAt`. The scanner-only
  `wallets` / `newWallets` form is gone (the testnet scanner refuses it). Only the identity's own owner key may sign a
  ledger invoice: a scoped agent key is refused with `NOT_OWNER`.

### Removed

- The REST method `consolidate` (the gateway route was removed; consolidation runs inside the gateway). No MCP tool
  offered it.

### Changed

- `market_positions` without a `marketId` looks up at most the first 100 positions per call (one market read each,
  6 at a time). When there are more, the answer carries `truncated: true`, `total` (all positions) and a `note`
  naming how many were shown; ask for one market by `marketId` for the rest.
- `markets_list` reads the token registry once per distinct collateral, not once per market, 6 at a time.

### Added

- Prediction-market tools over `client.markets`: reads `markets_list`,
  `market_get`, `market_book`, `market_positions`, `market_eligibility`,
  `market_my_orders`, `order_status`, `market_order_preview`; writes
  `market_order_place`, `market_order_cancel`, `market_mint`, `market_merge`,
  `market_redeem`. Prices in cents, shares and collateral in human units,
  collateral labelled from the token registry.
- Before an order or a mint is signed, the server re-reads the market and
  refuses when it is not open (`MARKET_NOT_OPEN`), its status is from one
  node or its tenant is unread (`MARKET_UNCONFIRMED`), the size is outside
  the market's limits, or the key's spending policy refuses the worst-case
  cost (`guard.ts` `marketSpendRefusal`: asset allowlist, recipient
  allowlist, per-transaction cap, co-sign threshold, then `MARKETS_POLICY_KEY`
  because Varnir.Markets v1 refuses every key that carries a policy).
- `market_order_place` signs and then posts as two steps: no gateway answering
  the post is `OUTCOME_UNKNOWN` (not retryable) with the `orderHash`, since
  placing again would sign a second order. `maxFeeBps` is required (the
  `feeCapBps` that `market_order_preview` returns). A mint or merge with no
  answer from the ledger is not retryable.
- A sell's summary reports what it receives after fees (at least its leg less
  the fee on it) and the most fee it can pay (the cap on 99 cents a share);
  its worst-case collateral cost is 0.
- A key with no policy is refused for market writes (`POLICY_MISSING`) unless
  `VARNIR_ALLOW_UNSCOPED_KEY` is set.
- `market_dispute` checks the market is optimistic, has an undisputed proposal
  and is inside its window before signing.
- `cancel_order` refuses a market order's hash and points to
  `market_order_cancel`.
- Opt-in tools `market_resolve_vote`, `market_dispute`, `markets_join`,
  `markets_leave`, registered only with `VARNIR_MARKETS_OPT_IN_TOOLS=on`.
- `VARNIR_MARKETS_TENANT`: the default tenant for `markets_list`.
- REST methods `markets.*` mapping the same SDK calls; the four opt-in ones
  are served only with `VARNIR_MARKETS_OPT_IN_TOOLS=on`.
- Server instructions name the market reads as safe, say testnet markets are
  play money, that resolvers decide outcomes, and that a policy-scoped key
  cannot trade markets yet.

### Changed

- A `LedgerRejection` that came after an earlier node failed in transport
  (`afterTransportFailure`) is reported as `OUTCOME_UNKNOWN` instead of a
  clean refusal: the earlier attempt may have committed. A `POLICY_*`
  refusal keeps its code and `policy: true`.

## 0.6.0 - 2026-09-28

The last version actually published to npm is 0.4.0. 0.5.0 and this version
were both cut without a publish; the notes below cover
everything since 0.4.0.

### Added

- `PLAN_LIMIT` refusals (a create over the caller's plan cap) are now
  reported to the client with the cap facts (`limit`, `planId`, `count`,
  `cap`, and `stale` when the plan couldn't be read), instead of a bare
  refusal.
- Server instructions and tool annotations describing what this server is
  and that its write tools move real funds, so MCP clients no longer refuse
  the tool list outright.

### Changed

- A send that raises `chain-client`'s new `OUTCOME_UNKNOWN` (a committed
  transaction whose result couldn't be read back in time) is answered as
  HTTP 409, telling the calling assistant to confirm the outcome before
  retrying rather than resending blind.
- Depends on `@varnir/chain-client` `0.7.0` (`workspace:*`); see that package's CHANGELOG for what moved.

### Fixed

- Several e2e test expectations corrected for L1 gas holds, on-ledger
  self-send confirms, straight-through recipients, and repeat-payment refs
  (no behavioural change to the server itself).
