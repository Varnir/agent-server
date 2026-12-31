<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme-header-dark.png">
  <img alt="Varnir" src="assets/readme-header-light.png">
</picture>

# @varnir/agent-server

The Varnir agent server: a small server you run yourself that lets your own AI
assistant (Claude, Gemini, ChatGPT or another) read balances, trade and move
funds on Varnir, bounded by an on-ledger spending policy attached to the key
you give it. Varnir never holds the key - it lives in your environment, on your
host, under your control.

Assistants connect to it over MCP, the Model Context Protocol, the standard
that AI assistants use to call tools, or over plain HTTP. (MCP is unrelated to
MPC, multi-party computation, which Varnir uses elsewhere for signing keys.)

It offers fifteen tools - eight reads (identity, balances, tokens,
the order book, transaction history, a transfer's settlement receipt, the
key's own spend policy, an invoice) and seven writes (post an order, fill an
order, place a market order, cancel an order, send to an L1 address, transfer
to another Varnir identity on L2, create an invoice on the ledger), plus thirteen prediction-market tools (eight reads, five
writes) and four more behind an opt-in; see "Prediction markets" below. The same
operations are also reachable over a plain REST API, off by default - see
"The REST SecureAPI" below. Writes are refused outright unless the key this
server signs with actually carries a spend policy; see "Before you start".

## Why it exists

AI agents are one of the audiences Varnir's plans are sized for (each plan
includes a number of agent key pairs; see
[credits](https://docs.varnir.site/commercial/credits)). An
agent needs to hold a key to act, and handing an assistant an unbounded key
is the risk. This server lets a customer run the key on their own machine or
cloud account while the ledger itself enforces the limits:
`Varnir.CryptoTransfer` checks the key's spend policy (per-transaction
ceiling, rolling-period cap, recipient allowlist, co-sign threshold) on every
send, whatever the server does. The server speaks MCP, so Claude, Gemini, ChatGPT and other clients connect
without Varnir-specific code. Varnir never holds the key.

## Before you start

**Mint a policy-scoped agent key in the scanner's keys card, with the spend
policy you want the assistant bound by, before you put anything in
`VARNIR_PRIVATE_KEY`.**

Do not hand this server your identity's owner key. It will not do what you
expect: at boot, the server reads its own key back off the ledger and checks
what it actually is before allowing any write. If that key turns out to be

- the identity's **owner** key (no spend policy exists to bound it),
- a key with **no spend policy** attached, or
- a key with the **`readonly`** or **`offledger`** role (the money contracts
  refuse these write access regardless of any policy attached to them),

the server starts anyway, but **read-only**: every write tool and every write
REST method is refused before it ever reaches the ledger, with a message
explaining why. This is deliberate - the entire security argument for this
server is that the on-ledger policy is the hard bound on what a connected
assistant can spend, and that argument only holds when the key actually
carries one. There is an escape hatch (`VARNIR_ALLOW_UNSCOPED_KEY=i-understand`
in `.env.example`) for operators who understand they are removing that bound;
do not reach for it to make an error message go away.

Once you have the key, set `VARNIR_PRIVATE_KEY`, `VARNIR_IDENTITY`, and
`VARNIR_NETWORK` (e.g. `testnet`).

## Quick start

Node 20.19.4 or later. The server is published on npm as
`@varnir/agent-server`, with the command `varnir-agent-server`:

```bash
npm install -g @varnir/agent-server
varnir-agent-server
```

Or from a checkout of this repository:

```bash
npm install
npm run build
node dist/index.js
```

Set the environment first (see `.env.example`). The server logs which mode it
started in (`writes`, `read-only`, or it exits with `refuse` if the key isn't
even attached to `VARNIR_IDENTITY`) before it starts serving anything.

## Commands

From `package.json`, run with `npm run <script>`:

| Command | What it does |
| --- | --- |
| `build` | `tsc -p tsconfig.json`, output in `dist/` |
| `start` | `node dist/index.js` |
| `typecheck` | Typechecks the source and the tests (`tsconfig.test.json`) |
| `test` | Runs the eleven unit test files in `test/` with `tsx`, one after another |
| `test:e2e` | Live test against a real network (`test/e2e.ts`); needs `.env.e2e`, exits 0 printing what to set if anything is missing |
| `test:e2e-policy` | Live policy matrix across key roles (`test/e2e-policy-matrix.ts`) |
| `clean` | Removes `dist/` |
| `lint` | Not configured (echoes a message) |

## Configuration

Read in `src/config.ts`; `.env.example` documents each one. Set them in the
process environment (a secret manager for the key).

| Variable | Required? | Default | What it does |
| --- | --- | --- | --- |
| `VARNIR_PRIVATE_KEY` | **yes** | - | The policy-scoped agent key the server signs with. Never logged |
| `VARNIR_IDENTITY` | **yes** | - | The identity that key belongs to |
| `VARNIR_NETWORK` | **yes** | - (`.env.example` uses `testnet`) | Which Varnir network to use |
| `VARNIR_MCP_STDIO` | no | on | MCP over stdin/stdout |
| `VARNIR_MCP_HTTP` | no | off | MCP Streamable HTTP on `POST /mcp` |
| `VARNIR_MCP_HTTP_TOKEN` | when MCP HTTP is on | - | Bearer token, at least 32 characters |
| `VARNIR_MCP_HTTP_HOST` | no | `127.0.0.1` | Bind address |
| `VARNIR_MCP_HTTP_PORT` | no | `PORT`, then `8787` | Listen port |
| `VARNIR_MCP_HTTP_ALLOW_REMOTE` | for a non-loopback host | - | Must be exactly `i-understand` |
| `VARNIR_AGENT_SERVER_COMMIT` | no | - | A 7-40 hex commit (optionally `-dirty`) stamped at build or deploy; the unauthenticated MCP HTTP `GET /health` returns it as `commit`, beside `version` (this package's own), for the operator console's Deploys page. Anything else reads as null |
| `VARNIR_HTTP_API`, `VARNIR_HTTP_API_TOKEN`, `VARNIR_HTTP_API_HOST`, `VARNIR_HTTP_API_PORT`, `VARNIR_HTTP_API_WRITES`, `VARNIR_HTTP_API_ALLOW_REMOTE` | no | off / - / `127.0.0.1` / `8788` / off / - | The REST SecureAPI; see below |
| `VARNIR_ALLOW_UNSCOPED_KEY` | no | - | Exactly `i-understand` lets an owner or policy-less key write. Removes the on-ledger bound |
| `VARNIR_MARKETS_OPT_IN_TOOLS` | no | off | `on` registers the four opt-in prediction-market tools and REST methods (resolver vote, dispute, join, leave); see "Prediction markets" |
| `VARNIR_PAY_INVOICE_TOOL` | no | off | `on` registers `pay_invoice` (MCP only; no REST method). Not yet proven live; see "Paying an invoice" |
| `VARNIR_MARKETS_TENANT` | no | - | A tenant id (64 hex) that `markets_list` browses when the assistant gives none |
| `VARNIR_MAX_PROVIDER_FEE_BPS` | no | `300` | **Interim; may be removed.** The most provider (tenancy) withdrawal fee the server signs as a bound on one `send` (MCP and REST), in basis points of the amount. Accepts only `300` (the ledger's own 3% limit) until the tag-free switch-on; any other value stops the server. A quote above it is sent unbound, as before, not refused. See "Provider fee on `send`" |
| `PORT` | no | - | Injected by Cloud Run and Azure Container Apps; used when `VARNIR_MCP_HTTP_PORT` is unset |

The live tests read their own `AGENT_E2E_*` variables from `.env.e2e`
(copy `.env.e2e.example`, which also lists the fixture setup).

## Provider fee on `send`

An account that is a member of a tenancy (a provider) may pay that tenancy's withdrawal fee on an L1 withdrawal once
tag-free fees (`tenantFeeFromIdentity`) are switched on in the ledger; until then nothing is charged. `send` (MCP and REST) goes through chain-client `send()`, which names the
member's fee shard itself from the sender's id and the tenancy's fee config read off the ledger nodes; no Varnir-run
server is asked for it. The route is `send()`'s own (`auto`), unchanged. Before signing, the server reads the fee
quote itself (`quoteTenantFee`) and passes the quoted withdrawal fee as chain-client's withdrawal-only bound
`maxWithdrawalTenantFee`:

- **Layer 1:** chain-client signs it as the member's bound, so a fee that rises before signing is refused
  (`VALIDATION`, nothing signed), never charged.
- **Ledger** (a Varnir identity, or an address of a Varnir wallet): chain-client ignores it. While the switch is off
  (as more than half of the ledger nodes serve it: chain-client `readTagFreeFeesOn`, cached two minutes, any failure
  read as off) the transfer is exactly as before, never the tagged (capped) form, which the ledger charges even before
  the switch-on. Once the nodes say it is on, the server also passes the quoted TRANSFER fee as `maxTenantFee`, the
  bound on the ledger route, so a fee that rose is refused there too. This holds whatever the by-address lookup
  answers; the server makes no lookup of its own.
- **A quote above 3% of the amount** (a flat fee on a small amount): no bound is signed and nothing is refused, so the
  send goes out exactly as before; once the switch is on, the ledger refuses a fee above 3% itself.
- **Not a member, or the quote cannot be read** (decimals, amount, tenancy, fee config): sent exactly as before.

With the switch off, chain-client's existing retry sends the plain withdrawal, as before: nothing changes for a member
while tag-free fees are off. `VARNIR_MAX_PROVIDER_FEE_BPS` is interim and may be removed (all of it is in
`src/provider-fee-cap.ts`). It accepts only `300`, the default, and binds both quotes (withdrawal and, once the switch
is on, transfer) by it. The server now reads the switch, so a lower limit could be enforced once the switch is on, but
it would refuse sends a member's own tenancy prices legitimately; whether to allow one is a switch-on decision, not made here.

The assistant cannot set or raise the bound: neither surface takes a `maxTenantFee`, `maxWithdrawalTenantFee`,
`settlement` or `tenant` input, and REST `transferOnLedger` drops a posted `maxTenantFee` and `tenant`. The MCP result
carries `providerFee` (`raw`, `amount`, `decimals`, `shardId`, and `signedCap`, null when no bound was signed), or
`null` when the transaction carries no fee; the REST result is the SDK's transfer, with `tenant` when a fee was carried. `transfer_on_ledger` (MCP and REST
`transferOnLedger`) quotes and caps the member's transfer fee the same way, but only once the ledger nodes say the
switch is on; with it off it is exactly as before (no quote, no cap). Its MCP result carries `providerFee` only when the
transaction carried a fee. `pay_invoice` signs its own quoted `payerFee` (see below).

## Paying an invoice (`pay_invoice`)

**Not yet proven live.** Built against the chain-client's `payInvoice` and the ledger's `payinvoice` entry, tested with
fakes only. Off by default.

`VARNIR_PAY_INVOICE_TOOL=on` registers one tool, `pay_invoice(invoiceId, tenant?, maxPayerFee?)`. It pays one open Varnir invoice (hub or tenancy) from the
account's Layer-2 balance, in a single ledger transaction (no Layer-1 transfer). It spends real balance and is
irreversible once settled. One invoice per call. The tool is MCP only: there is no REST method for it.

What happens, in order, and each step refuses with nothing signed:

1. The tool needs write mode (a scoped key with a spending policy, as for `send`).
2. The ledger's `payInvoice.enabled` switch must be on. The server reads it from every configured gateway and wants at
   least two to say on and none to say off (the same rule as the scanner's pay page). Otherwise: `PAY_INVOICE_OFF`.
3. The invoice is read from the ledger nodes. Your own, a closed one and an expired one are refused.
4. The key's spending policy is checked against the invoice's asset, amount and merchant (the invoice's creator
   identity): asset allowlist, recipient allowlist, per-transaction limit, and an invoice larger than the whole period
   cap. A key whose policy cannot be read is refused. What remains of a rolling period cap is not readable, so the ledger
   decides that one.
5. The ledger signs and applies the same rules itself. The result is one of:
   - `paid`: settled. The result carries `serviceFee` (about the most the invoice's tenancy takes out of what the
     merchant receives; "0" for a hub invoice), `payerFee` (the payer's own tenancy fee, taken from the balance on top
     of the amount) and `shardIds`.
   - `held`: the first payment to this merchant is debited and reserved for 24 hours (`holdId`, `holdUntil`). It is not
     final. The account owner can cancel it before it ends (the SDK's `cancelHeldTransfer`, or the wallet); the server
     has no tool for that.
   - `awaiting_cosign`: over the co-sign threshold. Nothing moved; a `proposal` waits for a different key to confirm it.
     The server never confirms its own proposals.

Tenancy invoices and members (stage F; not yet proven live): after the policy check the tool asks the SDK for a quote
with this key and then pays with `maxPayerFee` set to the quoted `payerFee`, so a fee that rises before signing is
`PRICE_TOO_HIGH`. An account that is a member of a tenancy always pays with that tenancy's tag. For a member of the
invoice's own tenancy that is automatic; for a member of another tenancy (or paying a hub invoice) pass
`tenant: {id: "<64-hex master id>"}`, otherwise it is refused with `VALIDATION`. `maxPayerFee` (smallest units, a string)
is an optional bound on that fee. A payment that names a tenancy is never raised for approval, so these are refused
before signing, with nothing signed: a key that needs a co-signer's or the treasury's approval, a key with a spending
policy paying tagged, a tenancy that signs every transfer itself (`TENANT_NEEDS_GATEWAY`), a revoked or expired
membership, and a suspended tenancy. Pay the invoice's address on Layer 1 instead. An untagged hub-invoice payment can
still become an `awaiting_cosign` proposal.

## Prediction markets

The market tools (`src/markets-tools.ts`) wrap `client.markets` from
`@varnir/chain-client`. Prices are whole cents (1 to 99), shares and
collateral are human decimals of the market's collateral token (one share pays
one whole token if its outcome wins), and the collateral is labelled from the
token registry (for example `USDT on TRX-NILE`). Every result carries the ids
to follow up with: `marketId`, `orderHash`, `umid`.

| Tool | Kind | What it does |
| --- | --- | --- |
| `markets_list` | Read | A tenant's markets: question, status, whether each trades now, times, collateral, order size limits |
| `market_get` | Read | One market in full, with its rules and resolution trail |
| `market_book` | Read | Depth on the YES line with best bid and ask, and what buying YES or NO costs now |
| `market_positions` | Read | YES and NO held, per market (one market: with the collateral balance). Without a `marketId`, at most the first 100 positions; past that `truncated: true`, `total` and a `note` |
| `market_eligibility` | Read | Whether this identity may trade a tenant's markets, and the contract's reason if not |
| `market_my_orders` | Read | This identity's resting orders in one market |
| `order_status` | Read | One order's standing on the gateways (market or exchange order) |
| `market_order_preview` | Read | The confirmation summary of an order (side, outcome, shares, price, cost or proceeds, `feeCapBps`, the most fee it can pay, worst-case cost, for a sell the least it receives after fees, question, close time) and whether the server would place it; signs nothing |
| `market_order_place` | Write | Signs and posts the order, after the checks below. `maxFeeBps` is required: the previewed `feeCapBps` |
| `market_order_cancel` | Write | Cancels one of this identity's market orders |
| `market_mint` | Write | Locks collateral for a YES+NO pair, after the checks below |
| `market_merge` | Write | Burns a YES+NO pair for the collateral back |
| `market_redeem` | Write | Redeems every share held in a final market |
| `market_resolve_vote` | Opt-in write | A resolver's vote (needs the resolver identity's owner key) |
| `market_dispute` | Opt-in write | Disputes an optimistic market's proposal, posting the dispute bond |
| `markets_join` / `markets_leave` | Opt-in write | Asks an operator for access to its markets, or withdraws that consent |

The opt-in tools are absent (not merely refused) unless
`VARNIR_MARKETS_OPT_IN_TOOLS=on`: they post a bond, or speak for the user to an
operator.

Worst cases come from `Varnir.Markets` `runMatch`, where the taker pays the
fee on its collateral leg. A buy never pays more than shares times its price,
so it pays at most that plus the fee cap on it. A sell pays no collateral: the
fee comes out of what it receives. Its leg can be larger than shares times its
price, though (a higher bid, or a 1 cent NO seller), so its fee can reach the
cap on 99 cents a share; it still receives at least its own leg less the fee on
that leg.

Before `market_order_place` or `market_mint` signs anything, the server
re-reads the market and refuses when:

- the market is not open, or `tradeBlock` says it does not trade now
  (`MARKET_NOT_OPEN`);
- its status came from one ledger node (`confirmed: false`) or its tenant
  could not be read (`MARKET_UNCONFIRMED`), or the read failed (the SDK's
  error, for example `NODE_UNREACHABLE`);
- the size is off the market's step, under its minimum or over its maximum
  per order (`VALIDATION`);
- the key's spending policy refuses the worst-case cost (`guard.ts`
  `marketSpendRefusal`). For a buy that is shares times price plus the fee
  cap; for a sell, 0 (it pays no collateral); for a mint, the amount; for a dispute, the
  bond. The checks run in `Varnir.CryptoTransfer`'s order against the rule for
  the market's collateral: asset allowlist (`POLICY_ASSET_DENIED`), recipient
  allowlist, where the market id must be listed (`POLICY_RECIPIENT_DENIED`),
  per-transaction cap (`POLICY_PER_TX_EXCEEDED`), co-sign threshold
  (`POLICY_COSIGN_REQUIRED`: markets have no held proposals). A key that
  could not be found is refused (`POLICY_UNKNOWN`). A key with no policy is
  refused (`POLICY_MISSING`) unless `VARNIR_ALLOW_UNSCOPED_KEY` is set, so a
  policy removed after boot cannot leave market writes uncapped.

The order is signed, then posted, as two steps. If no gateway answers the post,
the tool returns `OUTCOME_UNKNOWN` (not retryable) with the `orderHash`: check
`order_status` or `market_my_orders` before placing again, because a new call
signs a new order. Any other write tool or REST write method that gets no
answer returns `OUTCOME_UNKNOWN` too (HTTP 409), because the write may have
reached the ledger; a mint or merge names `market_positions` as the thing to
check first. A read that gets no answer stays `NODE_UNREACHABLE`, retryable. The exchange `cancel_order` refuses a market order's
hash and names `market_order_cancel`.

**A policy-scoped key cannot trade markets yet.** `Varnir.Markets` v1 and the
gateways' order intake refuse any key that carries a spending policy for
orders, mints and bonds, because the contract cannot count a market spend
against the policy. So a spend inside every limit is still refused, with
`MARKETS_POLICY_KEY`, before anything is signed. Cancel, merge and redeem
work with any key that can write. Trading today needs a key without a policy,
which this server only uses with `VARNIR_ALLOW_UNSCOPED_KEY=i-understand`;
then the market's own caps and the contract are the only bounds.

The REST methods `markets.*` map the same SDK calls one to one, like the
exchange methods: they do not run the server-side checks above (the SDK and
the contract still refuse what they refuse), and the opt-in ones are served
only with `VARNIR_MARKETS_OPT_IN_TOOLS=on`.

## Deploying to your own cloud account

You can also run this server in your own Google Cloud, Azure, or AWS
account instead of on a local machine - it is still your account and your
key either way; Varnir runs none of this infrastructure and never sees the
key. See `deploy/README.md` for one-click deploy buttons, the ARM/
CloudFormation templates, and `Dockerfile` for the container image (built
from the published npm package, not this repo's source). Varnir publishes no
container image: the Azure and AWS templates ask for one you built yourself.

## Connecting a client

By default the server speaks MCP over stdio (`VARNIR_MCP_STDIO=on`), which is
how a client that can launch a local process connects. Copy the block for
your client and fill in your identity. The stdio blocks below take
`VARNIR_PRIVATE_KEY` from the environment; do not type the key into them.
Replace
`/absolute/path/to/agent-server/dist/index.js` with the real absolute
path to the built entry point on your machine (the package's `bin` name is
`varnir-agent-server` if you install it globally instead of pointing at
`dist/index.js` directly).

### Claude Code

On macOS, Linux or WSL (bash or zsh), run this in the project folder you use
Claude Code in; it is added for that folder only:

```bash
claude mcp add --transport stdio varnir \
  --env 'VARNIR_PRIVATE_KEY=${VARNIR_PRIVATE_KEY}' --env VARNIR_IDENTITY=... --env VARNIR_NETWORK=testnet \
  -- node /absolute/path/to/agent-server/dist/index.js
```

Claude Code saves what it is given in `~/.claude.json`, so a key typed here,
or an unquoted `$VARNIR_PRIVATE_KEY` your shell expands, ends up there in
plain text. Single-quoted, the placeholder `${VARNIR_PRIVATE_KEY}` is saved
instead and filled in when Claude Code starts the server.

Set the key in the shell you start `claude` from. This reads it without
showing it or leaving it in your shell history; paste the key and press Enter:

```bash
read -rs VARNIR_PRIVATE_KEY && export VARNIR_PRIVATE_KEY
```

**If you set this up with the older command** (no single quotes), your key may
be saved in plain text in `~/.claude.json` and in backups under
`~/.claude/backups`. Revoke that key in your wallet's Keys section and mint a
new one. Then run `claude mcp remove varnir` in the same project folder and add
it again with the command above.

### Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "varnir": {
      "command": "/absolute/path/to/varnir-agent.sh",
      "args": []
    }
  }
}
```

A key typed into that file would stay there in plain text, so point it at a
wrapper script instead. Save this as `varnir-agent.sh` and `chmod +x` it:

```bash
#!/bin/sh
: "${VARNIR_PRIVATE_KEY:?VARNIR_PRIVATE_KEY is not set in this process's environment}"
export VARNIR_IDENTITY="..."
export VARNIR_NETWORK="testnet"
exec node /absolute/path/to/agent-server/dist/index.js
```

Set `VARNIR_PRIVATE_KEY` in the environment Claude Desktop starts from, not in
the script. MCP clients may pass only some environment variables to a server;
if the script stops with the error above, the variable did not reach it.

### Gemini CLI

This recipe substitutes `$VARNIR_PRIVATE_KEY` and `$VARNIR_IDENTITY` from the
shell environment, so `export` both in the shell you launch `gemini` from
first - an unset variable resolves to an empty string here rather than
erroring, which just pushes the failure to server boot instead of catching it
here.

Add to `~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "varnir": {
      "command": "node",
      "args": ["/absolute/path/to/agent-server/dist/index.js"],
      "env": {
        "VARNIR_PRIVATE_KEY": "$VARNIR_PRIVATE_KEY",
        "VARNIR_IDENTITY": "$VARNIR_IDENTITY",
        "VARNIR_NETWORK": "testnet"
      },
      "timeout": 30000
    }
  }
}
```

### ChatGPT (Streamable HTTP, over a tunnel)

ChatGPT cannot launch a local process - it needs a publicly reachable HTTPS
URL, so this recipe uses the MCP HTTP transport (`POST /mcp`) behind a tunnel
instead of stdio. `VARNIR_MCP_HTTP_TOKEN` (at least 32 characters) is now
**mandatory whenever `VARNIR_MCP_HTTP=on`, even on loopback** - without it,
any other local user or process on the same host could reach the full write
set with no authentication at all. A remote bind additionally requires
`VARNIR_MCP_HTTP_ALLOW_REMOTE=i-understand` - `cloudflared` puts you on a
public hostname even though the process itself still listens on loopback, so
in practice you need the token either way. Without the token set, the server
refuses to start with `VARNIR_MCP_HTTP=on` at all.

Run this from this package's folder, after the build in "Quick start" above:

```bash
VARNIR_PRIVATE_KEY=... VARNIR_IDENTITY=... VARNIR_NETWORK=testnet \
VARNIR_MCP_HTTP=on VARNIR_MCP_HTTP_TOKEN=<a-random-string-32-chars-or-longer> \
VARNIR_MCP_HTTP_ALLOW_REMOTE=i-understand \
node dist/index.js
```

Expose it:

```bash
cloudflared tunnel --url http://localhost:8787
```

Then in ChatGPT: Settings -> Connectors -> Advanced -> Developer mode -> Add
custom connector, URL `<tunnel-url>/mcp`, bearer token
`<the token you set above>`.

## The REST SecureAPI

The SDK's methods are also reachable over plain HTTP, for integrating
software that can only call HTTP endpoints rather than speak MCP. It is off
by default (`VARNIR_HTTP_API=off`) and every gate below is enforced in
`src/config.ts` before the process will even start with it on.

| Variable | Default | Required | Notes |
|---|---|---|---|
| `VARNIR_HTTP_API` | off | No | Enable with `on`/`true`/`1` |
| `VARNIR_HTTP_API_TOKEN` | - | Yes, when enabled | No default, minimum 32 characters |
| `VARNIR_HTTP_API_HOST` | `127.0.0.1` | No | Loopback by default |
| `VARNIR_HTTP_API_PORT` | 8788 | No | Integer [1, 65535] |
| `VARNIR_HTTP_API_WRITES` | off | No | Reads only until set `on` |
| `VARNIR_HTTP_API_ALLOW_REMOTE` | - | Conditional | Exactly `i-understand`; required for a non-loopback host |

**Turning this on with writes enabled and a non-loopback bind puts a
money-moving endpoint on the network.** Anyone who can reach that host and
port and holds the bearer token can move funds within whatever the signing
key's on-ledger policy allows - the policy still bounds them, but the network
exposure itself is real and irreversible the moment someone finds the port.
Keep it on loopback with writes off unless you have a specific, considered
reason to do otherwise, and prefer a tunnel with its own auth in front of it
over binding a public interface directly.

Every write method is also refused if the server's own key came up
read-only at boot (see "Before you start"), on top of the `VARNIR_HTTP_API_WRITES`
gate - two independent checks, not one.

One method needs calling out specifically: **`getWallet` is classified as a
write**, even though the name and its use elsewhere as a read look
innocuous. When this identity has no wallet yet on a given chain, `getWallet`
falls through to claiming a pregenerated L1 wallet from the pool and signing
a `Varnir.AssignOwner` transaction to establish ownership - a real
ledger-mutating write, on its first call for that chain. `send` calls
`getWallet` internally for the same reason. Both are refused with
`VARNIR_HTTP_API_WRITES=off` or in read-only mode, exactly like any other
write.

Example, once you have `VARNIR_HTTP_API=on` and a token set:

```bash
curl -s -X POST http://127.0.0.1:8788/v1/getBalances \
  -H "Authorization: Bearer $VARNIR_HTTP_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}'
```

Creating an invoice is one call. The invoice is created on the ledger
(Varnir.Invoices) and paid to one wallet: a wallet the identity already owns on
`chain` is reused, or one is claimed when none can take it. It is a write, and
only the identity's own owner key may sign it: a scoped agent key is refused
with `NOT_OWNER`.

```bash
curl -s -X POST http://127.0.0.1:8788/v1/createInvoice \
  -H "Authorization: Bearer $VARNIR_HTTP_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Order 1042","amount":"100","currency":"USDT","chain":"niles"}'
```

The response carries the hosted payment page (`url`), the address the payer
pays (`address`) and the exact amount (`amount`, `rawAmount`). Pass
`fixedExpireAt` (a few minutes ahead, unique per invoice) and repeat the same
call after `OUTCOME_UNKNOWN`: the first invoice is found
instead of a second one created.

`GET /v1/methods` (also bearer-authenticated) lists every method the server
will accept and whether it is a write. `GET /v1/health` is unauthenticated and
carries no identity or key data - just whether the process is up and whether
it is running read-only.

## Security model

- **The assistant's confirmation is advice, not a control.** The server's
  instructions ask a connected assistant to confirm an order with you and to
  report a held send as not sent, but the assistant decides whether to
  follow them. An assistant that has been misled, for
  example by instructions hidden in a web page, an email or a tool result it
  read (prompt injection), can send without asking, up to whatever the
  key's on-ledger policy allows.
- **The ledger is the real limit.** The key's spend policy (per-transaction
  ceiling, rolling-period cap, recipient allowlist) is checked by the ledger
  on every send, whatever this server or the assistant does. A send over the
  co-sign threshold is held as a proposal and moves nothing until a
  different key confirms it. Set the policy to what you are willing to lose
  to a misled assistant.
- **Some keys always start read-only.** With the identity's owner key or a
  key with no spend policy, the server refuses every write unless
  `VARNIR_ALLOW_UNSCOPED_KEY=i-understand` is set, and then no on-ledger
  policy bounds the assistant at all (trading on prediction markets needs
  it; see "Prediction markets"). A `readonly`, `offledger` or `verifier` key
  stays read-only whatever you set, because the money contracts refuse it
  writes.
- **It cannot release held sends.** There is no tool or REST method to
  confirm or void a held proposal. You confirm or refuse it yourself, with a
  different key, in your wallet; unconfirmed proposals expire after 24
  hours.
- **The bearer token guards the HTTP transports.** Anyone holding
  `VARNIR_MCP_HTTP_TOKEN` or a REST key can use the server as the assistant
  would. Serve remote endpoints over HTTPS only (the templates in `deploy/`
  do).

## Security

The signing key lives in your environment - your host is the trust boundary,
not Varnir. Whoever can read that environment (or the process's memory) can
sign whatever the key's on-ledger policy allows. The on-ledger spending
policy - per-transaction ceiling, rolling-period cap, recipient allowlist,
co-sign threshold - is the real bound on a connected assistant, not this
server; this server is defence in depth around that bound (see `src/guard.ts`
for exactly what it checks and why). To revoke access, remove the key from
the identity in the scanner - that is the authoritative shutoff, independent
of whether this process is still running.

Reads are ungated by design: `get_balances`, `list_transactions`,
`get_identity`, and the equivalent REST methods, do not check the guard mode
and are always answerable once the server is running at all. Anything that
can talk to this server - over stdio, MCP HTTP, or the REST API - can see
your balances and transaction history, whether or not it can move anything.
Do not treat "read-only mode" as "safe to expose"; treat it as "cannot sign."

`list_transactions` deposit rows can read `pending` before a deposit is
credited, on any chain, and `failed` when its transaction left the chain
without being credited (replaced, dropped, reorganised away or reverted).
Either can later turn `confirmed`. Only `confirmed` means the balance moved.

## What it will not do

- **No key management on any surface.** There is no tool and no REST method
  to add a key, remove a key, or change an approval threshold - `addKey`,
  `removeKey` and `setApprovalThreshold` are absent from `REST_METHODS` on
  purpose and must stay absent. Keys can be read (`listLedgerKeys`) and never
  written.
- **One deliberate, narrower exception:** a `verifier` or `dual` key (both
  stake 80) that has NOT itself raised a transfer proposal can still hit the
  ledger's co-sign band on that proposal - the contract treats that as a
  genuine co-sign confirmation and releases it without re-checking that
  key's own spend policy, because the policy was already checked when the
  proposal was raised. `confirmTransfer` and `listPendingApprovals` would let
  a connected assistant enumerate and release someone else's held proposal at
  the proposal's amount, ignoring its own per-tx ceiling, period cap and
  allowlist - the one way this server's design lets a key widen its own
  effective authority. Both are absent from `REST_METHODS` for exactly this
  reason and must stay absent; neither has an MCP tool, so nothing regresses.
  Aside from this, nothing reachable from a connected assistant can widen
  that assistant's own authority.
- **No recovery on any surface.** There is no tool and no REST method to
  start, approve or complete an account recovery (social recovery, guardian
  approval, key replacement), and none may be added. An assistant must never
  approve a recovery; the server instructions say so. Recovery is the account
  owner's, in their own wallet.
- **No remaining-allowance figure.** `get_spend_policy` reports the
  *configured limits* on this key - per-transaction ceiling, rolling-period
  cap, allowlist, co-sign threshold - not how much of the period's cap is
  left. Remaining allowance against a rolling-period cap is not readable
  through the SDK yet.
- **`get_transfer` cannot tell "still settling" apart from "held for a
  co-sign that will never settle on its own"**, given only a umid. That
  distinction genuinely exists only in `send`'s/`transfer_on_ledger`'s own
  return at submission time (`awaiting_cosign` plus the `proposal`) - looking
  the umid up afterwards, which is all `get_transfer` does, cannot recover it.
  Telling them apart from a umid alone would need reading this identity's
  pending-approvals list, which is deliberately not wired into any MCP tool
  (see the point above) - so `get_transfer` says so plainly rather than
  guessing, and a `not_settled` result should be read as "no receipt yet,"
  not "still settling."
- **No writes behind an owner, policy-less, `readonly` or `offledger` key.**
  The server starts read-only in all four cases rather than silently running
  with unbounded or contract-refused authority; see "Before you start" for
  what each one means and how to fix it.

## Tests

```bash
npm test
```

Unit tests cover config parsing, key matching, the write guard, tool
errors, read and write tools, the REST surface and method list, MCP HTTP,
and MCP presentation. `test:e2e` and `test:e2e-policy` move small, real
amounts on a live network and need fixtures described in
`.env.e2e.example`; they are not part of `test`.

## Related docs

- [`deploy/README.md`](deploy/README.md): deploying to your own cloud account
- [Connect your AI](https://docs.varnir.site/guides/connect-your-ai): the public guide
- [Agent payments](https://docs.varnir.site/sdk/agent-payments) and [keys and spend policies](https://docs.varnir.site/sdk/keys)
- [`CHANGELOG.md`](CHANGELOG.md)

## Licence

Licensed under the MIT licence; see [`LICENSE`](LICENSE).
