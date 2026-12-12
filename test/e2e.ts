/**
 * LIVE end-to-end test of the propose/verify money flow, against a REAL
 * Varnir network - not a mock. It moves real (small, configurable) amounts
 * of money on whatever network AGENT_E2E_NETWORK points at.
 *
 * THIS DOES NOT RUN AS PART OF `pnpm test`, which stays green and offline
 * in CI. Run it explicitly, with a real two-key fixture in the environment:
 *
 *   set -a; source .env.e2e; set +a
 *   pnpm --filter @varnir/agent-server test:e2e
 *
 * See .env.e2e.example for every variable and how to build the fixture. If
 * any required variable is absent, this prints what to set and exits 0 -
 * it is never a failure that this wasn't configured, and every wait below
 * is bounded, so it never hangs.
 *
 * ---------------------------------------------------------------------------
 * ONE SCENARIO, TWO DRIVERS
 * ---------------------------------------------------------------------------
 * The money scenario below is written ONCE, against a small `Driver`
 * interface, and run twice: once through `buildTools` (the MCP tool layer an
 * assistant actually hits) and once straight against `VarnirClient` (the SDK
 * that layer wraps).
 *
 * The point is NOT redundancy. The bug this suite was built around was a
 * TOOL-LAYER TRANSLATION error: `VarnirClient.send()` returning a proposal is
 * a SUCCESS CARRYING A HOLD, not a thrown error, and the tool layer read it as
 * "sent". A layer's own self-report cannot catch that - only running the same
 * scenario through both and checking they agree on GROUND TRUTH can: did money
 * actually move, was a proposal actually raised. So each driver normalises its
 * OWN layer's result shape, with NO shared mapping helper between them - a
 * shared helper would launder exactly the disagreement this exists to surface
 * - and every balance assertion is kept per driver, because the L2 balance is
 * the one witness that does not depend on either layer being honest.
 *
 * ---------------------------------------------------------------------------
 * WHERE THE TWO SURFACES DELIBERATELY DIFFER
 * ---------------------------------------------------------------------------
 * The tool layer exposes NO `confirmTransfer` and NO `voidTransfer`, and that
 * asymmetry is a security decision, not a gap to close (see README.md's "What
 * it will not do" - a connected assistant releasing a co-signed hold at the
 * proposal's own amount, bypassing its OWN spend policy, is the one way this
 * design would let a key widen its own authority). So confirming and voiding
 * are NOT part of the per-driver scenario: they run ONCE, at the end, through
 * the SDK only. Nothing below adds a tool to make the two surfaces symmetric.
 *
 * ---------------------------------------------------------------------------
 * WHAT IT COSTS, AND WHAT IT LEAVES BEHIND
 * ---------------------------------------------------------------------------
 * Because the scenario runs twice, a full run moves roughly DOUBLE what the
 * single-pass version did: two straight-through sends instead of one, plus the
 * one held proposal it confirms. Amounts are derived from the key's own
 * on-ledger policy (or AGENT_E2E_STRAIGHT_AMOUNT) and are small, but check the
 * fixture is funded for two passes, not one.
 *
 * Each pass also raises held proposals, so two passes leave twice as many.
 * This suite no longer strands them (stranding is how seven accumulated on the
 * real testnet identity): it CONFIRMS one held send - proving the money really
 * moves on the second key's signature - and VOIDS every other proposal it
 * raised, exercising both terminal states. Anything it still could not retire
 * is reported through `outstanding` at the end rather than left silent.
 *
 * A rolling `periodCap` on the asset under test is a real second-pass hazard:
 * the first pass can consume the window and make the second pass fail for a
 * reason that has nothing to do with either layer. That is detected up front
 * and SKIPPED with the numbers quoted, never reported as a failure.
 */
import {
  VarnirClient,
  VarnirError,
  onWirePublicKey,
  chainConfig,
  fromRawAmount,
  toRawAmount,
  gatewayGet,
} from '@varnir/chain-client';
import type {
  VarnirNetwork,
  VarnirBalance,
  SpendPolicy,
  AssetRule,
  TransferProposal,
} from '@varnir/chain-client';
import {classifyKey} from '../src/guard.js';
import {samePublicKey} from '../src/key-match.js';
import {buildTools} from '../src/tools.js';

// ---------------------------------------------------------------------------
// 0. Env + skip-cleanly gate
// ---------------------------------------------------------------------------

const REQUIRED_VARS = [
  'AGENT_E2E_IDENTITY',
  'AGENT_E2E_PROPOSER_PRIVATE_KEY',
  'AGENT_E2E_VERIFIER_PRIVATE_KEY',
  'AGENT_E2E_L1_RECIPIENT',
] as const;

const missing = REQUIRED_VARS.filter((name) => !process.env[name]?.trim());
if (missing.length > 0) {
  console.log('SKIPPED: this live e2e test needs a real, funded two-key testnet fixture.');
  console.log(`Missing: ${missing.join(', ')}`);
  console.log('See .env.e2e.example for what each one is and how to build the fixture.');
  console.log("This is not a failure - the suite is off by default so `pnpm test` stays green and offline.");
  process.exit(0);
}

const IDENTITY = process.env.AGENT_E2E_IDENTITY!.trim();
const NETWORK = (process.env.AGENT_E2E_NETWORK?.trim() || 'testnet') as VarnirNetwork;
const PROPOSER_KEY = process.env.AGENT_E2E_PROPOSER_PRIVATE_KEY!.trim();
const VERIFIER_KEY = process.env.AGENT_E2E_VERIFIER_PRIVATE_KEY!.trim();
const L1_RECIPIENT = process.env.AGENT_E2E_L1_RECIPIENT!.trim();
const L2_RECIPIENT = process.env.AGENT_E2E_L2_RECIPIENT?.trim() || IDENTITY;
const CHAIN_ALIAS = process.env.AGENT_E2E_CHAIN?.trim() || 'niles';
const STRAIGHT_THROUGH_FALLBACK = process.env.AGENT_E2E_STRAIGHT_AMOUNT?.trim() || '0.1';
/**
 * The recipient for case e (the straight-through send that is meant to
 * really move money). `L1_RECIPIENT` above is the fixture identity's OWN
 * niles wallet - deliberately reused for cases a/b/c, where nothing is
 * supposed to move anyway. But since send() auto-routes a payment to an
 * address a Varnir identity owns as an on-ledger self-send, using
 * it here would be balance-neutral by construction and the "the L2 balance
 * DROPS" assertion below could never pass. This needs an address NO Varnir
 * identity owns, so `send()`'s 'auto' settlement takes the real L1
 * presign/withdrawal path and the debit is genuine. Defaults to the same
 * fixed external testnet address Varnir's own end-to-end tests use as their
 * DESTINATION_ADDRESS (also testnet-tokens' deployer) - confirmed not to
 * be one of Varnir's own pool wallets.
 */
const STRAIGHT_THROUGH_RECIPIENT = process.env.AGENT_E2E_STRAIGHT_RECIPIENT?.trim() || 'TEGYekZeiAGKVaQWraeWJhPrWKx2AEyZ2P';

// A fresh id per process run, so a `ref` built from it can never collide with
// an earlier run's - the repeat-payment guard's 10-minute window means two
// runs close together would otherwise fingerprint-collide on the SAME ref,
// not just the two drivers within one run colliding with each other.
const RUN_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

// ---------------------------------------------------------------------------
// Bookkeeping
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
let skippedCount = 0;
const outstanding: string[] = [];

function section(title: string): void {
  console.log(`\n=== ${title} ===`);
}

function check(behaviour: string, ok: boolean, detail?: string): void {
  if (ok) {
    passed++;
    console.log(`✔️  PASS  ${behaviour}`);
  } else {
    failed++;
    console.error(`❌ FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

function skip(behaviour: string, reason: string): void {
  skippedCount++;
  console.log(`⏭️  SKIP  ${behaviour} - ${reason}`);
}

const {ledgerCode, nativeDecimals} = chainConfig(CHAIN_ALIAS as never);
const ASSET_KEY = `${ledgerCode}:#native`;

function humanAmount(raw: bigint): string {
  return fromRawAmount(raw.toString(), nativeDecimals);
}

function nativeBalance(list: VarnirBalance[]): VarnirBalance | undefined {
  return list.find((b) => String(b.chain) === CHAIN_ALIAS && b.token === null);
}

/**
 * Reads the presign gas hold Varnir.CryptoTransfer actually recorded for a
 * NATIVE L1 withdrawal's umid, straight off the ledger - not a guess.
 *
 * `VarnirClient`'s typed wrappers drop this field (the same reason
 * scanner-web's agent-provenance.ts walks raw stream docs instead of the
 * SDK): a native send debits `amount + gasHold` in the SAME commit that
 * writes the `l1.presign` stream (`this.eventData.gasHold = this.gasHold`,
 * Varnir.CryptoTransfer.ts), so the umid's own `<umid>:umid` document names
 * that presign stream (`streams.new[0].id`) the instant `send()` returns -
 * no polling needed, unlike the eventual L1 receipt.
 *
 * Returns null (never throws) on any unexpected shape or read failure, so a
 * caller can skip the assertion with the reason spelled out rather than
 * crash the whole scenario over a read that was never the thing under test.
 */
async function readPresignGasHold(client: VarnirClient, umid: string): Promise<bigint | null> {
  try {
    const txDoc = await gatewayGet<{streams?: {new?: {id?: string}[]}}>(
      client.config.gateways,
      `/console/stream/${encodeURIComponent(`${umid}:umid`)}`,
    );
    const presignId = txDoc?.streams?.new?.[0]?.id;
    if (typeof presignId !== 'string' || !presignId) return null;
    const presignDoc = await gatewayGet<{gasHold?: {amount?: string} | null}>(
      client.config.gateways,
      `/console/stream/${encodeURIComponent(presignId)}`,
    );
    const amount = presignDoc?.gasHold?.amount;
    return typeof amount === 'string' && amount ? BigInt(amount) : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// The driver abstraction
// ---------------------------------------------------------------------------

/**
 * What a transfer attempt MEANT, stated in terms of ground truth rather than
 * in either layer's own vocabulary:
 *
 *  - `sent`    the ledger executed it; money moved.
 *  - `held`    the ledger accepted it and executed NOTHING, storing a proposal
 *              for a co-signing key. A success, not an error - the exact trap
 *              this suite exists to keep the tool layer out of.
 *  - `refused` the ledger (or the layer in front of it) declined; nothing was
 *              recorded at all.
 */
type TransferOutcome =
  | {kind: 'sent'; umid: string}
  | {kind: 'held'; umid: string; proposal: TransferProposal}
  | {kind: 'refused'; code: string; isPolicy: boolean; detail: string};

interface SendArgs {
  chain: string;
  to: string;
  amount: string;
  token?: string;
  ref?: string;
}

interface LedgerTransferArgs {
  to: string;
  chain: string;
  amount: string;
  token?: string;
  ref?: string;
}

interface Driver {
  readonly name: string;
  send(args: SendArgs): Promise<TransferOutcome>;
  transferOnLedger(args: LedgerTransferArgs): Promise<TransferOutcome>;
  balances(): Promise<VarnirBalance[]>;
  spendPolicy(): Promise<{keyFound: boolean; policy: SpendPolicy | null}>;
}

/**
 * Drives the MCP tool layer.
 *
 * Its contract is `{status, ...}` and it NEVER throws for a refusal: every
 * failure comes back as `status: 'error'` with a structured `error` (see
 * tool-error.ts, which is also what decides `error.policy`). Note `send`
 * reports a straight-through as `'sent'` while `transfer_on_ledger` reports
 * `'ok'` - two different words for the same ground truth, mapped separately
 * here on purpose rather than collapsed by a helper.
 */
function toolLayerDriver(tools: Map<string, {handler(a: Record<string, unknown>): Promise<unknown>}>): Driver {
  async function callRaw(name: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const tool = tools.get(name);
    if (!tool) throw new Error(`No such tool: ${name}`);
    return tool.handler(args);
  }
  async function call(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return (await callRaw(name, args)) as Record<string, unknown>;
  }
  function refusal(out: Record<string, unknown>): TransferOutcome {
    const err = (out.error ?? {}) as Record<string, unknown>;
    return {
      kind: 'refused',
      code: typeof err.code === 'string' ? err.code : '(no code)',
      isPolicy: err.policy === true,
      detail: JSON.stringify(out),
    };
  }

  // A 'sent'/'ok' body that nonetheless carries a proposal is self-
  // contradictory, and it is precisely the shape of the bug this suite exists
  // to catch: a held transfer reported as a completed one. Deriving `sent`
  // from the status field ALONE would let that through, so check the proposal
  // slot too and fail loudly with the raw body rather than trusting the label.
  function settled(out: Record<string, unknown>): TransferOutcome {
    if (out.proposal != null) {
      return {
        kind: 'refused',
        code: 'CONTRADICTORY_SENT_WITH_PROPOSAL',
        isPolicy: false,
        detail: JSON.stringify(out),
      };
    }
    return {kind: 'sent', umid: String(out.umid)};
  }

  return {
    name: 'tool-layer',

    async send(args) {
      const out = await call('send', {chain: args.chain, to: args.to, amount: args.amount, ...(args.token ? {token: args.token} : {}), ...(args.ref ? {ref: args.ref} : {})});
      if (out.status === 'sent') return settled(out);
      if (out.status === 'awaiting_cosign') {
        return {kind: 'held', umid: String(out.umid), proposal: out.proposal as TransferProposal};
      }
      if (out.status === 'error') return refusal(out);
      // Any other status is itself a translation bug: report it as a refusal
      // carrying the raw body so the assertion that expected sent/held fails
      // loudly with the evidence attached, rather than being silently coerced.
      return {kind: 'refused', code: `UNEXPECTED_STATUS:${String(out.status)}`, isPolicy: false, detail: JSON.stringify(out)};
    },

    async transferOnLedger(args) {
      const out = await call('transfer_on_ledger', {to: args.to, chain: args.chain, amount: args.amount, ...(args.token ? {token: args.token} : {}), ...(args.ref ? {ref: args.ref} : {})});
      if (out.status === 'ok') return settled(out);
      if (out.status === 'awaiting_cosign') {
        return {kind: 'held', umid: String(out.umid), proposal: out.proposal as TransferProposal};
      }
      if (out.status === 'error') return refusal(out);
      return {kind: 'refused', code: `UNEXPECTED_STATUS:${String(out.status)}`, isPolicy: false, detail: JSON.stringify(out)};
    },

    async balances() {
      return (await callRaw('get_balances')) as VarnirBalance[];
    },

    async spendPolicy() {
      const out = await call('get_spend_policy');
      return {
        keyFound: out.keyFound === true,
        policy: out.keyFound === true ? ((out.policy as SpendPolicy | null) ?? null) : null,
      };
    },
  };
}

/**
 * Drives `VarnirClient` directly.
 *
 * Its contract is the opposite shape to the tool layer's: a refusal THROWS
 * (`VarnirError`, carrying `code`), and a held transfer does NOT throw - it
 * resolves with `.proposal` set and no money moved (see send()'s own doc
 * comment and errors.ts: `POLICY_COSIGN_REQUIRED` comes from Varnir.Swap,
 * never from a held send). Which codes mean "the spend policy refused this"
 * is read from errors.ts here, independently of tool-error.ts's own list -
 * if the two ever drift apart, this pair of drivers is what shows it.
 */
function sdkDriver(client: VarnirClient, agentPublicKey: string): Driver {
  const POLICY_CODES = new Set([
    'POLICY_PER_TX_EXCEEDED',
    'POLICY_ASSET_DENIED',
    'POLICY_RECIPIENT_DENIED',
    'POLICY_PERIOD_CAP_EXCEEDED',
    'POLICY_COSIGN_REQUIRED',
    'SCOPE_DENIED',
  ]);
  function thrown(e: unknown): TransferOutcome {
    if (e instanceof VarnirError) {
      return {kind: 'refused', code: e.code, isPolicy: POLICY_CODES.has(e.code), detail: e.message};
    }
    return {kind: 'refused', code: 'UNKNOWN', isPolicy: false, detail: e instanceof Error ? e.message : String(e)};
  }

  return {
    name: 'sdk',

    async send(args) {
      try {
        const t = await client.send({chain: args.chain as never, to: args.to, amount: args.amount, token: args.token, ref: args.ref});
        return t.proposal ? {kind: 'held', umid: t.umid, proposal: t.proposal} : {kind: 'sent', umid: t.umid};
      } catch (e) {
        return thrown(e);
      }
    },

    async transferOnLedger(args) {
      try {
        const t = await client.transferOnLedger({
          to: args.to,
          chain: args.chain as never,
          amount: args.amount,
          token: args.token,
          ref: args.ref,
        });
        return t.proposal ? {kind: 'held', umid: t.umid, proposal: t.proposal} : {kind: 'sent', umid: t.umid};
      } catch (e) {
        return thrown(e);
      }
    },

    async balances() {
      return client.getBalances();
    },

    async spendPolicy() {
      const keys = await client.listLedgerKeys();
      const mine = keys.find((k) => samePublicKey(k.publicKey, agentPublicKey));
      if (!mine) return {keyFound: false, policy: null};
      return {keyFound: true, policy: (mine.policy as SpendPolicy | null) ?? null};
    },
  };
}

// ---------------------------------------------------------------------------
// Policy reading - the contract's own precedence, not a paraphrase of it
// ---------------------------------------------------------------------------

/**
 * Finds the rule governing `ASSET_KEY` the way Varnir.CryptoTransfer finds it:
 * network and token compared separately and CASE-INSENSITIVELY, so a casing
 * difference in the stored key cannot make this test read a different rule
 * than the contract enforces.
 */
function assetRuleFor(policy: SpendPolicy | null): AssetRule | undefined {
  const rules = policy?.rules ?? {};
  const sep = ASSET_KEY.indexOf(':');
  const wantNet = ASSET_KEY.slice(0, sep).toLowerCase();
  const wantTok = ASSET_KEY.slice(sep + 1).toLowerCase();
  for (const key of Object.keys(rules)) {
    const at = key.indexOf(':');
    if (key.slice(0, at).toLowerCase() === wantNet && key.slice(at + 1).toLowerCase() === wantTok) {
      return rules[key];
    }
  }
  return undefined;
}

/**
 * The co-sign threshold that ACTUALLY governs this asset, in raw units, or
 * null when no amount can trip it.
 *
 * This mirrors Varnir.CryptoTransfer's own read exactly (search that contract
 * for `policyCoSignOver`), because a paraphrase here would test the wrong
 * amount against the real rule:
 *
 *   - The PER-ASSET `coSignOver` wins whenever it is `!= null`. Present beats
 *     absent, so a per-asset `'-1'` ("never co-sign this asset") defeats an
 *     armed top-level value - that is the whole reason the per-asset field
 *     exists, and `!== '-1'` at the wrong level gets it backwards.
 *   - Only an asset with NO rule at all falls back to `policy.coSignOver`,
 *     which is deprecated and scale-ambiguous across assets.
 *   - The threshold is ARMED by `>= 0`, not by `!== '-1'` - any negative value
 *     reads as "never", exactly as the contract's `getBN(x).gte(0)` does.
 */
function effectiveCoSignOver(policy: SpendPolicy | null, rule: AssetRule | undefined): bigint | null {
  const raw = rule?.coSignOver != null ? rule.coSignOver : policy?.coSignOver;
  if (raw == null) return null;
  const value = BigInt(raw);
  return value >= 0n ? value : null;
}

// ---------------------------------------------------------------------------
// The scenario - written once, run per driver
// ---------------------------------------------------------------------------

/** A proposal this run raised, so this run can retire it rather than strand it. */
interface RaisedProposal {
  id: string;
  amountRaw: bigint;
  /** 'send' proposals are the ones case 5 can confirm and watch settle on L1. */
  via: 'send' | 'transfer_on_ledger';
  driver: string;
  describe: string;
}

interface ScenarioResult {
  driver: string;
  /** What this layer reported the key's own policy to be, for a cross-layer comparison. */
  policyJson: string;
  /** Case label -> the ground-truth outcome this layer produced (or 'skipped'). */
  outcomes: Record<string, string>;
  raised: RaisedProposal[];
}

interface ScenarioPlan {
  hasPolicy: boolean;
  policy: SpendPolicy | null;
  rule: AssetRule | undefined;
  perTxMaxRaw: bigint | null;
  coSignOverRaw: bigint | null;
  /** The straight-through amount, or null when the policy leaves no room for one. */
  straightRaw: bigint | null;
  /** Whether this identity's own treasury holds EVERY send regardless of the key's policy. */
  treasuryHoldsEverything: boolean;
}

function planFrom(
  read: {keyFound: boolean; policy: SpendPolicy | null},
  treasuryHoldsEverything: boolean,
): ScenarioPlan {
  const hasPolicy = read.keyFound && read.policy != null;
  const policy = hasPolicy ? read.policy : null;
  const rule = assetRuleFor(policy);
  const perTxMaxRaw = rule?.perTxMax !== undefined ? BigInt(rule.perTxMax) : null;
  const coSignOverRaw = effectiveCoSignOver(policy, rule);

  let straightRaw: bigint | null;
  if (coSignOverRaw !== null && coSignOverRaw > 1n) {
    straightRaw = coSignOverRaw - 1n;
  } else if (coSignOverRaw === null) {
    straightRaw = BigInt(toRawAmount(STRAIGHT_THROUGH_FALLBACK, nativeDecimals));
  } else {
    straightRaw = null; // coSignOver is 0 or 1 raw unit: no room strictly below it
  }
  if (straightRaw !== null && perTxMaxRaw !== null && straightRaw > perTxMaxRaw) straightRaw = perTxMaxRaw;

  return {hasPolicy, policy, rule, perTxMaxRaw, coSignOverRaw, straightRaw, treasuryHoldsEverything};
}

async function runScenario(driver: Driver, client: VarnirClient, treasuryHoldsEverything: boolean): Promise<ScenarioResult> {
  const tag = `[${driver.name}]`;
  const outcomes: Record<string, string> = {};
  const raised: RaisedProposal[] = [];

  // Each driver reads the policy THROUGH ITS OWN LAYER, and every amount
  // below is derived from what it reports - nothing is hardcoded, and if the
  // two layers disagree about the policy, case 3 below says so.
  const read = await driver.spendPolicy();
  const plan = planFrom(read, treasuryHoldsEverything);
  const policyJson = JSON.stringify({keyFound: read.keyFound, policy: read.policy});
  console.log(`${tag} spend policy: ${policyJson}`);
  if (!plan.hasPolicy) {
    console.log(`${tag} this key's own policy could not be read - the policy-derived cases below will all skip.`);
  } else {
    console.log(
      `${tag} perTxMax on ${ASSET_KEY}: ${plan.perTxMaxRaw === null ? '(none)' : humanAmount(plan.perTxMaxRaw)}; ` +
        `effective coSignOver: ${plan.coSignOverRaw === null ? '(never)' : humanAmount(plan.coSignOverRaw)} ` +
        `(${plan.rule?.coSignOver != null ? 'per-asset rule' : 'top-level fallback'}); ` +
        `assetsAllowlisted: ${plan.policy?.assetsAllowlisted === true}`,
    );
  }

  // -----------------------------------------------------------------------
  // a. Hard policy refusal (per-transaction ceiling)
  // -----------------------------------------------------------------------
  const aLabel = `${tag} an amount above perTxMax is refused`;
  if (!plan.hasPolicy) {
    skip(aLabel, "this key's own policy could not be read");
    outcomes['perTxMax refusal'] = 'skipped';
  } else if (plan.perTxMaxRaw === null) {
    skip(aLabel, `this key's policy sets no perTxMax on ${ASSET_KEY}`);
    outcomes['perTxMax refusal'] = 'skipped';
  } else {
    const overAmount = humanAmount(plan.perTxMaxRaw + 1n);
    console.log(
      `${tag} Sending ${overAmount} ${ledgerCode} to ${L1_RECIPIENT} - 1 raw unit above the ${humanAmount(plan.perTxMaxRaw)} ceiling...`,
    );
    const before = nativeBalance(await driver.balances());
    const beforeRaw = before ? BigInt(before.raw) : null;
    const out = await driver.send({chain: CHAIN_ALIAS, to: L1_RECIPIENT, amount: overAmount});
    console.log(`${tag} Outcome: ${JSON.stringify(out)}`);
    check(aLabel, out.kind === 'refused', `got ${out.kind}`);
    check(
      `${tag} the refusal carries POLICY_PER_TX_EXCEEDED`,
      out.kind === 'refused' && out.code === 'POLICY_PER_TX_EXCEEDED',
      JSON.stringify(out),
    );
    check(`${tag} the refusal is flagged as a policy failure`, out.kind === 'refused' && out.isPolicy, JSON.stringify(out));
    const after = nativeBalance(await driver.balances());
    const afterRaw = after ? BigInt(after.raw) : null;
    check(
      `${tag} the L2 balance is UNCHANGED by the refused over-perTxMax send`,
      beforeRaw !== null && afterRaw !== null && afterRaw === beforeRaw,
      `before ${beforeRaw?.toString()} after ${afterRaw?.toString()}`,
    );
    outcomes['perTxMax refusal'] = out.kind === 'refused' ? `refused:${out.code}` : out.kind;
  }

  // -----------------------------------------------------------------------
  // b. Asset refusal (allowlist)
  // -----------------------------------------------------------------------
  const bLabel = `${tag} an asset outside the allowlist is refused`;
  if (!plan.hasPolicy) {
    skip(bLabel, "this key's own policy could not be read");
    outcomes['allowlist refusal'] = 'skipped';
  } else if (plan.policy?.assetsAllowlisted !== true) {
    skip(bLabel, "this key's policy does not set assetsAllowlisted");
    outcomes['allowlist refusal'] = 'skipped';
  } else {
    // listTokens is a plain read with one shape on both layers; the token
    // being hunted here is scenario SETUP, not the behaviour under test.
    const tokens = await client.listTokens();
    const ruleKeys = new Set(Object.keys(plan.policy.rules ?? {}).map((k) => k.toLowerCase()));
    const offAllowlist = tokens.find(
      (t) => t.network.toUpperCase() === ledgerCode.toUpperCase() && !ruleKeys.has(`${ledgerCode}:${t.address}`.toLowerCase()),
    );
    if (!offAllowlist) {
      skip(bLabel, `no token on ${ledgerCode} sits outside this key's rules to test against`);
      outcomes['allowlist refusal'] = 'skipped';
    } else {
      console.log(`${tag} Attempting to send 1 unit of ${offAllowlist.symbol} (${offAllowlist.address}), which is not in this key's rules...`);
      const out = await driver.send({chain: CHAIN_ALIAS, to: L1_RECIPIENT, amount: '1', token: offAllowlist.address});
      console.log(`${tag} Outcome: ${JSON.stringify(out)}`);
      check(bLabel, out.kind === 'refused', `got ${out.kind}`);
      check(
        `${tag} the refusal carries POLICY_ASSET_DENIED`,
        out.kind === 'refused' && out.code === 'POLICY_ASSET_DENIED',
        JSON.stringify(out),
      );
      check(`${tag} the asset refusal is flagged as a policy failure`, out.kind === 'refused' && out.isPolicy, JSON.stringify(out));
      outcomes['allowlist refusal'] = out.kind === 'refused' ? `refused:${out.code}` : out.kind;
    }
  }

  // -----------------------------------------------------------------------
  // c. Co-sign hold on `send`
  // -----------------------------------------------------------------------
  const cLabel = `${tag} a send above coSignOver is held, not sent`;
  const holdRaw = plan.coSignOverRaw === null ? null : plan.coSignOverRaw + 1n;
  if (!plan.hasPolicy) {
    skip(cLabel, "this key's own policy could not be read");
    outcomes['send hold'] = 'skipped';
  } else if (holdRaw === null) {
    skip(cLabel, "this key's effective coSignOver is unset or negative (never) - no amount can trip it");
    outcomes['send hold'] = 'skipped';
  } else if (plan.perTxMaxRaw !== null && holdRaw > plan.perTxMaxRaw) {
    skip(cLabel, 'no amount sits strictly between coSignOver and perTxMax on this policy');
    outcomes['send hold'] = 'skipped';
  } else {
    const before = nativeBalance(await driver.balances());
    const beforeRaw = before ? BigInt(before.raw) : null;
    if (beforeRaw === null || beforeRaw < holdRaw) {
      skip(cLabel, `insufficient ${ledgerCode} balance (raw ${before?.raw ?? '0'}) to attempt raw ${holdRaw.toString()} - top up the fixture`);
      outcomes['send hold'] = 'skipped';
    } else {
      const amount = humanAmount(holdRaw);
      // A distinct ref per driver (and per run) so the SAME scenario run
      // twice - once per driver, with the SAME derived amount and recipient -
      // is never mistaken by the ledger for one payment repeated: that is
      // exactly the collision this suite hit before `ref` was threaded
      // through (see the repeat-payment guard).
      const ref = `${RUN_ID}-${driver.name}-hold-send`;
      console.log(`${tag} Sending ${amount} ${ledgerCode} to ${L1_RECIPIENT} - 1 raw unit above the ${humanAmount(holdRaw - 1n)} co-sign threshold...`);
      const out = await driver.send({chain: CHAIN_ALIAS, to: L1_RECIPIENT, amount, ref});
      console.log(`${tag} Outcome: ${JSON.stringify(out)}`);
      check(cLabel, out.kind === 'held', `got ${out.kind}`);
      check(`${tag} the held send returns a proposal`, out.kind === 'held' && typeof out.proposal?.id === 'string', JSON.stringify(out));
      const after = nativeBalance(await driver.balances());
      const afterRaw = after ? BigInt(after.raw) : null;
      check(
        `${tag} the L2 balance is UNCHANGED by the held send`,
        afterRaw !== null && afterRaw === beforeRaw,
        `before ${beforeRaw.toString()} after ${afterRaw?.toString()}`,
      );
      if (out.kind === 'held' && typeof out.proposal?.id === 'string') {
        raised.push({
          id: out.proposal.id,
          amountRaw: holdRaw,
          via: 'send',
          driver: driver.name,
          describe: `${amount} ${ledgerCode} to ${L1_RECIPIENT}`,
        });
      }
      outcomes['send hold'] = out.kind;
    }
  }

  // -----------------------------------------------------------------------
  // d. Co-sign hold on `transfer_on_ledger` - the critical path
  // -----------------------------------------------------------------------
  const dLabel = `${tag} a transfer_on_ledger above coSignOver is held, not moved`;
  if (!plan.hasPolicy) {
    skip(dLabel, "this key's own policy could not be read");
    outcomes['transfer hold'] = 'skipped';
  } else if (holdRaw === null) {
    skip(dLabel, "this key's effective coSignOver is unset or negative (never) - no amount can trip it");
    outcomes['transfer hold'] = 'skipped';
  } else if (plan.perTxMaxRaw !== null && holdRaw > plan.perTxMaxRaw) {
    skip(dLabel, 'no amount sits strictly between coSignOver and perTxMax on this policy');
    outcomes['transfer hold'] = 'skipped';
  } else {
    const before = nativeBalance(await driver.balances());
    const beforeRaw = before ? BigInt(before.raw) : null;
    if (beforeRaw === null || beforeRaw < holdRaw) {
      skip(dLabel, `insufficient ${ledgerCode} balance (raw ${before?.raw ?? '0'}) to attempt raw ${holdRaw.toString()}`);
      outcomes['transfer hold'] = 'skipped';
    } else {
      const amount = humanAmount(holdRaw);
      // Same reasoning as the send-hold case above: unique per driver+run.
      const ref = `${RUN_ID}-${driver.name}-hold-transfer`;
      console.log(`${tag} Transferring ${amount} ${ledgerCode} on-ledger to ${L2_RECIPIENT} - 1 raw unit above the co-sign threshold...`);
      const out = await driver.transferOnLedger({to: L2_RECIPIENT, chain: CHAIN_ALIAS, amount, ref});
      console.log(`${tag} Outcome: ${JSON.stringify(out)}`);
      check(dLabel, out.kind === 'held', `got ${out.kind}`);
      check(`${tag} the held transfer_on_ledger returns a proposal`, out.kind === 'held' && typeof out.proposal?.id === 'string', JSON.stringify(out));
      const after = nativeBalance(await driver.balances());
      const afterRaw = after ? BigInt(after.raw) : null;
      check(
        `${tag} the L2 balance is UNCHANGED by the held transfer_on_ledger (this is the exact path the Critical was in)`,
        afterRaw !== null && afterRaw === beforeRaw,
        `before ${beforeRaw.toString()} after ${afterRaw?.toString()}`,
      );
      if (out.kind === 'held' && typeof out.proposal?.id === 'string') {
        raised.push({
          id: out.proposal.id,
          amountRaw: holdRaw,
          via: 'transfer_on_ledger',
          driver: driver.name,
          describe: `${amount} ${ledgerCode} on-ledger to ${L2_RECIPIENT}`,
        });
      }
      outcomes['transfer hold'] = out.kind;
    }
  }

  // -----------------------------------------------------------------------
  // e. Straight-through (below coSignOver) - this one really moves money
  // -----------------------------------------------------------------------
  const eLabel = `${tag} a small send below coSignOver completes and the balance drops`;
  if (plan.treasuryHoldsEverything) {
    skip(
      eLabel,
      "this identity's requiresTreasury is '0' - its own treasury holds EVERY send regardless of the agent key's policy, so a straight-through cannot be produced on this fixture",
    );
    outcomes['straight-through'] = 'skipped';
  } else if (!plan.hasPolicy) {
    skip(eLabel, "this key's own policy could not be read");
    outcomes['straight-through'] = 'skipped';
  } else if (plan.straightRaw === null) {
    skip(eLabel, 'coSignOver leaves no room for an amount strictly below it');
    outcomes['straight-through'] = 'skipped';
  } else {
    const before = nativeBalance(await driver.balances());
    const beforeRaw = before ? BigInt(before.raw) : null;
    if (beforeRaw === null || beforeRaw < plan.straightRaw) {
      skip(eLabel, `insufficient ${ledgerCode} balance (raw ${before?.raw ?? '0'}) to attempt raw ${plan.straightRaw.toString()}`);
      outcomes['straight-through'] = 'skipped';
    } else {
      const amount = humanAmount(plan.straightRaw);
      // Same reasoning again: this one actually moves money, so a repeat
      // collision here isn't just a held-vs-refused mismatch, it would leave
      // the second driver's balance assertion looking at an unmoved balance.
      const ref = `${RUN_ID}-${driver.name}-straight`;
      // STRAIGHT_THROUGH_RECIPIENT, not L1_RECIPIENT: this is the one case
      // whose whole point is that money really moves, so it needs a
      // recipient no Varnir identity owns - see that constant's doc comment.
      console.log(`${tag} Sending ${amount} ${ledgerCode} to ${STRAIGHT_THROUGH_RECIPIENT} - below the co-sign threshold, should settle straight through...`);
      const out = await driver.send({chain: CHAIN_ALIAS, to: STRAIGHT_THROUGH_RECIPIENT, amount, ref});
      console.log(`${tag} Outcome: ${JSON.stringify(out)}`);
      check(eLabel, out.kind === 'sent', `got ${out.kind}: ${JSON.stringify(out)}`);
      const after = nativeBalance(await driver.balances());
      const afterRaw = after ? BigInt(after.raw) : null;
      if (out.kind === 'sent') {
        // This is a real L1 withdrawal (STRAIGHT_THROUGH_RECIPIENT is an
        // address no Varnir identity owns), and Varnir.CryptoTransfer's
        // sign->presign rewrite debits amount + a presign gas hold in the
        // SAME commit that raises the l1.presign stream - the hold rides on
        // top of the amount until confirmation releases what wasn't spent.
        // Read what the ledger actually recorded rather than assume a fixed
        // figure: the hold scales with the network's own gas price cap.
        const gasHoldRaw = await readPresignGasHold(client, out.umid);
        check(
          `${tag} the L2 balance DROPS by the sent amount plus the presign gas hold`,
          beforeRaw !== null && afterRaw !== null && gasHoldRaw !== null &&
            beforeRaw - afterRaw === plan.straightRaw + gasHoldRaw,
          `before ${beforeRaw?.toString()} after ${afterRaw?.toString()} expected drop ${plan.straightRaw.toString()} ` +
            `+ presign gasHold ${gasHoldRaw !== null ? gasHoldRaw.toString() : '(could not read the presign stream)'}`,
        );

        console.log(
          `${tag} Settled umid: ${out.umid}. Polling for L1 confirmation to check the FINAL drop ` +
            `(amount + actual gas, once the unused hold is released back)...`,
        );
        try {
          const receipt = await client.waitForTransfer(out.umid, {timeoutMs: 180_000});
          const gasFeeRaw = receipt.confirmed?.gasFee != null ? BigInt(receipt.confirmed.gasFee) : null;
          const final = nativeBalance(await driver.balances());
          const finalRaw = final ? BigInt(final.raw) : null;
          check(
            `${tag} once confirmed, the L2 balance has dropped by exactly the sent amount plus the actual gas spent`,
            beforeRaw !== null && finalRaw !== null && gasFeeRaw !== null &&
              beforeRaw - finalRaw === plan.straightRaw + gasFeeRaw,
            `before ${beforeRaw?.toString()} final ${finalRaw?.toString()} expected drop ${plan.straightRaw.toString()} ` +
              `+ actual gasFee ${gasFeeRaw !== null ? gasFeeRaw.toString() : '(receipt carried none)'}`,
          );
        } catch (e) {
          check(`${tag} the straight-through send settles on L1`, false, e instanceof Error ? e.message : String(e));
        }
      }
      outcomes['straight-through'] = out.kind;
    }
  }

  return {driver: driver.name, policyJson, outcomes, raised};
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  section('Setup');
  console.log(`Identity: ${IDENTITY}`);
  console.log(`Network: ${NETWORK}`);
  console.log(`Chain under test: ${CHAIN_ALIAS}`);

  const agentClient = new VarnirClient({privateKeyHex: PROPOSER_KEY, identity: IDENTITY, network: NETWORK});
  const verifierClient = new VarnirClient({privateKeyHex: VERIFIER_KEY, identity: IDENTITY, network: NETWORK});

  const ledgerKeys = await agentClient.listLedgerKeys();
  // The UNTAGGED on-wire form - see guard.ts's own preamble for why
  // publicKeyForPrivateKey() would never match what listLedgerKeys() reports.
  const agentPub = onWirePublicKey(PROPOSER_KEY).publicKey;
  const verifierPub = onWirePublicKey(VERIFIER_KEY).publicKey;

  // ---------------------------------------------------------------------
  // 1. Boot classification - about guard.ts, so it is layer-independent and
  // runs once.
  // ---------------------------------------------------------------------
  section('1. Boot classification');
  const agentClassification = classifyKey(ledgerKeys, agentPub, false);
  console.log(`Agent key classified as: ${agentClassification.mode} - ${agentClassification.reason}`);
  check('the agent key classifies as writes', agentClassification.mode === 'writes');
  check("the guard's reason names a spend policy", agentClassification.reason.toLowerCase().includes('spend policy'));

  const verifierClassification = classifyKey(ledgerKeys, verifierPub, false);
  console.log(`Verifier key classified as: ${verifierClassification.mode} - ${verifierClassification.reason}`);

  const tools = new Map(
    buildTools({
      client: agentClient,
      identity: IDENTITY,
    network: 'TRX-NILE',
      publicKeyHex: agentPub,
      mode: agentClassification.mode,
      reason: agentClassification.reason,
    }).map((t) => [t.name, t] as const),
  );

  const drivers: Driver[] = [toolLayerDriver(tools), sdkDriver(agentClient, agentPub)];

  // Whether this identity's own treasury gates EVERY send is a property of the
  // identity, not of either layer, so it is read once. See the fixture note in
  // .env.e2e.example: '-1' is the ordinary "no blanket treasury hold" value.
  const identityStream = (await agentClient.getIdentityStream()) as unknown as Record<string, unknown>;
  const treasuryHoldsEverything = String(identityStream.requiresTreasury) === '0';
  console.log(`requiresTreasury: ${String(identityStream.requiresTreasury)}`);

  // ---------------------------------------------------------------------
  // Second-pass affordability: a rolling period cap is the one thing that
  // can make the SECOND driver fail for a reason that is nothing to do with
  // either layer.
  //
  // Only an EXECUTED transfer bumps the counter - Varnir.CryptoTransfer calls
  // bumpAgentUsage() beside the balance debit, never on the propose branch -
  // so one pass consumes the straight-through amount and nothing else. But the
  // cap is checked BEFORE the co-sign threshold, so a nearly-spent window
  // turns the second pass's HOLD cases into POLICY_PERIOD_CAP_EXCEEDED
  // refusals too. Both are covered by requiring headroom for the larger of the
  // two amounts on top of what pass one spends.
  // ---------------------------------------------------------------------
  const planningRead = await drivers[1]!.spendPolicy();
  const plan = planFrom(planningRead, treasuryHoldsEverything);
  let secondPassBlockedBy: string | null = null;
  if (plan.rule?.periodCap != null && plan.rule.windowMs != null) {
    const cap = BigInt(plan.rule.periodCap);
    const perPassSpend = plan.straightRaw ?? 0n;
    const largestSecondPassAmount =
      plan.coSignOverRaw !== null && (plan.straightRaw === null || plan.coSignOverRaw + 1n > plan.straightRaw)
        ? plan.coSignOverRaw + 1n
        : (plan.straightRaw ?? 0n);
    if (perPassSpend + largestSecondPassAmount > cap) {
      secondPassBlockedBy =
        `this key's ${ASSET_KEY} rule carries a periodCap of ${humanAmount(cap)} over ${plan.rule.windowMs}ms, and the first pass ` +
        `spends ${humanAmount(perPassSpend)} of it. A second pass needs headroom for ${humanAmount(largestSecondPassAmount)} more, ` +
        `which the window cannot supply - the second driver would be refused POLICY_PERIOD_CAP_EXCEEDED for a reason that has ` +
        `nothing to do with either layer. Raise the cap, shorten windowMs, or lower AGENT_E2E_STRAIGHT_AMOUNT to run both drivers.`;
    }
  }

  // ---------------------------------------------------------------------
  // 2. The scenario, once per driver
  // ---------------------------------------------------------------------
  const results: ScenarioResult[] = [];
  for (const driver of drivers) {
    section(`2.${results.length + 1} Scenario via ${driver.name}`);
    if (results.length > 0 && secondPassBlockedBy !== null) {
      skip(`the whole scenario runs again via ${driver.name}`, secondPassBlockedBy);
      continue;
    }
    results.push(await runScenario(driver, agentClient, treasuryHoldsEverything));
  }

  // ---------------------------------------------------------------------
  // 3. Do the two layers AGREE? This is the reason the scenario is run twice
  // at all: each layer's own self-report is exactly what a translation bug
  // corrupts, so the thing worth asserting is that both arrive at the same
  // ground truth from the same inputs.
  // ---------------------------------------------------------------------
  section('3. Cross-layer agreement');
  if (results.length < 2) {
    skip('the tool layer and the SDK agree case for case', 'only one driver ran - see the skip above');
  } else {
    const [first, second] = results as [ScenarioResult, ScenarioResult];
    check(
      `both layers report the same spend policy for this key`,
      first.policyJson === second.policyJson,
      `${first.driver}: ${first.policyJson} / ${second.driver}: ${second.policyJson}`,
    );
    const labels = [...new Set([...Object.keys(first.outcomes), ...Object.keys(second.outcomes)])];
    for (const label of labels) {
      const a = first.outcomes[label] ?? '(absent)';
      const b = second.outcomes[label] ?? '(absent)';
      check(
        `the tool layer and the SDK agree on '${label}'`,
        a === b,
        `${first.driver} said ${a}, ${second.driver} said ${b} - a disagreement here is a translation bug in one of them, not a flaky test`,
      );
    }
  }

  const allRaised = results.flatMap((r) => r.raised);
  console.log(`\nProposals raised by this run: ${allRaised.length}`);
  for (const p of allRaised) console.log(`  - ${p.id} (${p.via}, ${p.driver}): ${p.describe}`);

  // ---------------------------------------------------------------------
  // 4. Insufficient authority to confirm - run BEFORE confirming for real
  // (case 5), while a proposal is still live, or this would only ever observe
  // "already confirmed" rather than the actual refusal.
  //
  // SDK ONLY, and not because of convenience: the tool layer exposes no
  // confirm at all (see this file's header), so there is no second driver for
  // this to run against and none should be added.
  //
  // NOTE this is NOT the separation-of-duties case (self-confirmation), even
  // though the agent key happens to be the one that raised this proposal. The
  // agent/proposer key's stake is 0 - confirmTransfer's insufficient-authority
  // guard (stake < 80) trips first and throws NOT_OWNER before the
  // self-confirmation check (which would throw TREASURY_GATED) is ever
  // reached. That is the operative reason here: this key could not confirm ANY
  // proposal, its own or anyone else's.
  //
  // The TRUE separation-of-duties case - a key with enough stake to confirm
  // (>= 80) attempting to confirm a proposal IT raised - is not covered by
  // this fixture. Exercising it needs a `dual` key (stake 80, able to both
  // propose and confirm), and this fixture's verifier key cannot propose at
  // all. Not faked here; left as a known gap.
  // ---------------------------------------------------------------------
  section('4. Insufficient authority to confirm (SDK only - no tool exposes confirm)');
  const confirmable = allRaised.find((p) => p.via === 'send');
  if (!confirmable) {
    skip('a stake-0 agent key cannot confirm its own proposal', 'no held send proposal was raised to attempt this against');
  } else {
    console.log(`Agent key attempting to confirm its OWN proposal ${confirmable.id}...`);
    let threw = false;
    let code: string | undefined;
    let message = '';
    try {
      await agentClient.confirmTransfer(confirmable.id);
    } catch (e) {
      threw = true;
      message = e instanceof Error ? e.message : String(e);
      if (e instanceof VarnirError) code = e.code;
      console.log(`Rejected, as expected: ${message}`);
    }
    check('a stake-0 agent key cannot confirm its own proposal', threw);
    check('the rejection carries the insufficient-authority code', code === 'NOT_OWNER', `got code ${code ?? '(none)'}, message: ${message}`);
  }

  // ---------------------------------------------------------------------
  // 5. Verify and settle - the second key confirms ONE held send for real.
  // SDK only, same reason as above.
  // ---------------------------------------------------------------------
  section('5. Verify and settle (the second key confirms one held send)');
  const retired = new Set<string>();
  try {
    if (!confirmable) {
      skip('the verifier confirms the held send and it settles', 'no held send proposal was raised to confirm');
    } else {
      const before = nativeBalance(await agentClient.getBalances());
      const beforeRaw = before ? BigInt(before.raw) : null;
      console.log(`Verifier key confirming proposal ${confirmable.id} (raised via the ${confirmable.driver} driver)...`);

      // confirmable is always case c's held SEND proposal, and case c still
      // targets L1_RECIPIENT - this identity's OWN niles wallet - so send()'s
      // 'auto' settlement raised it as an ON-LEDGER transfer proposal, not an
      // L1 withdrawal (see L1_RECIPIENT's and STRAIGHT_THROUGH_RECIPIENT's
      // doc comments). That is deliberate: it is the only way this fixture
      // reaches the held on-ledger-transfer path at all.
      //
      // Because the recipient IS the sender's own identity, confirming this
      // proposal debits and credits the SAME balance in one commit: no L2
      // drop, and no L1 receipt to poll for (nothing ever left the ledger).
      // `confirmTransfer` not throwing IS the settlement succeeding -
      // Varnir.CryptoTransfer's commit() throws "Failed Commit Transaction"
      // on a failed on-ledger transfer rather than returning one.
      let confirmResult: {umid: string} | undefined;
      try {
        confirmResult = await verifierClient.confirmTransfer(confirmable.id);
        retired.add(confirmable.id);
        console.log(`Confirmed. umid: ${confirmResult.umid}`);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        check('confirmTransfer settles a held on-ledger transfer proposal', false, message);
        outstanding.push(
          `proposal ${confirmable.id} (${confirmable.via} of ${confirmable.describe}, raised via the ${confirmable.driver} driver) could NOT be confirmed: ${message}. ` +
            `Void it in the scanner.`,
        );
      }

      if (confirmResult) {
        check('confirmTransfer returns a umid', typeof confirmResult.umid === 'string' && confirmResult.umid.length > 0);

        const after = nativeBalance(await agentClient.getBalances());
        const afterRaw = after ? BigInt(after.raw) : null;
        check(
          'the L2 balance is UNCHANGED once the verifier confirms (on-ledger self-send: the debit and credit land on the same identity)',
          beforeRaw !== null && afterRaw !== null && afterRaw === beforeRaw,
          `before ${beforeRaw?.toString()} after ${afterRaw?.toString()}`,
        );

        const proposalAfter = await agentClient.getTransferProposal(confirmable.id);
        check('the proposal is consumed (single-use)', Boolean(proposalAfter?.approvedBy));
      } else {
        skip('the L2 balance is UNCHANGED once the verifier confirms', 'confirmTransfer itself failed - see the check above');
        skip('the proposal is consumed (single-use)', 'confirmTransfer itself failed - see the check above');
      }
    }
  } finally {
    // ---------------------------------------------------------------------
    // 6. Void everything else this run raised - in a `finally`, so this runs
    // even if section 5 above failed or threw for a reason nothing here
    // anticipated. A held proposal that is never retired sits on the
    // identity forever - which is how seven of them accumulated on the real
    // testnet fixture - so cleanup must not depend on section 5 having gone
    // smoothly.
    //
    // Voiding moves no money and cannot: the contract's void branch returns
    // before it ever reaches the amount logic. The agent key is entitled to
    // void these because it is the key that raised them (`proposedBy`).
    //
    // SDK only, same security reason as confirm: no tool exposes void either.
    // ---------------------------------------------------------------------
    section('6. Void every other proposal this run raised (SDK only - no tool exposes void)');
    const toVoid = allRaised.filter((p) => !retired.has(p.id));
    if (toVoid.length === 0) {
      skip('every proposal this run raised reaches a terminal state', 'this run raised no proposal that still needed voiding');
    } else {
      for (const p of toVoid) {
        try {
          const result = await agentClient.voidTransfer(p.id);
          console.log(`Voided ${p.id} (${p.via}, ${p.driver}). umid: ${result.umid}`);
          const after = await agentClient.getTransferProposal(p.id);
          check(
            `the ${p.via} proposal raised via ${p.driver} is voided (terminal, no money moved)`,
            Boolean(after?.voidedBy) && !after?.approvedBy,
            JSON.stringify(after),
          );
          retired.add(p.id);
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          check(`the ${p.via} proposal raised via ${p.driver} is voided (terminal, no money moved)`, false, message);
          outstanding.push(
            `proposal ${p.id} (${p.via} of ${p.describe}, raised via the ${p.driver} driver) could NOT be voided: ${message}. ` +
              `No funds moved by it - it is still held and will never settle without a co-signing key. Void or confirm it in the scanner.`,
          );
        }
      }
    }

    // Anything left unretired for a reason other than a failed void (there
    // should be none) is still reported rather than left silent.
    for (const p of allRaised) {
      if (retired.has(p.id) || outstanding.some((note) => note.includes(p.id))) continue;
      outstanding.push(
        `proposal ${p.id} (${p.via} of ${p.describe}, raised via the ${p.driver} driver) was neither confirmed nor voided. ` +
          `No funds moved by it - retire it in the scanner.`,
      );
    }
  }

  // ---------------------------------------------------------------------
  // 7. The repeat-payment guard itself: sending the SAME payment (same
  // sender, recipient, asset, amount and ref) twice in a row is refused the
  // second time with REPEAT_PAYMENT, naming the first payment's umid. SDK
  // only - this is the guard's own behaviour, not a translation-layer
  // concern, so there is no need to run it through both drivers.
  //
  // A 1-raw-unit on-ledger transfer is used deliberately: it is instant and
  // gas-free (no L1 settlement to wait for) and small enough to sit well
  // clear of any perTxMax/coSignOver threshold on this fixture's policy, so
  // this section does not depend on what that policy happens to be.
  // ---------------------------------------------------------------------
  section('7. Repeat-payment guard: an identical transfer is refused the second time');
  {
    const repeatRef = `${RUN_ID}-repeat-guard-probe`;
    const repeatAmount = fromRawAmount('1', nativeDecimals);
    console.log(`Sending ${repeatAmount} ${ledgerCode} on-ledger to ${L2_RECIPIENT} with ref '${repeatRef}'...`);
    let firstUmid: string | undefined;
    try {
      const first = await agentClient.transferOnLedger({to: L2_RECIPIENT, chain: CHAIN_ALIAS, amount: repeatAmount, ref: repeatRef});
      firstUmid = first.umid;
      console.log(`First transfer accepted${first.proposal ? ' (held, still counts as the payment for the guard)' : ''}. umid: ${first.umid}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      skip('an identical repeat transfer is refused with REPEAT_PAYMENT', `the first of the pair itself could not be sent: ${message}`);
    }
    if (firstUmid !== undefined) {
      console.log('Sending the IDENTICAL transfer again (same recipient, amount and ref)...');
      let threw = false;
      let code: string | undefined;
      let priorUmid: string | undefined;
      let message = '';
      try {
        await agentClient.transferOnLedger({to: L2_RECIPIENT, chain: CHAIN_ALIAS, amount: repeatAmount, ref: repeatRef});
      } catch (e) {
        threw = true;
        message = e instanceof Error ? e.message : String(e);
        if (e instanceof VarnirError) {
          code = e.code;
          priorUmid = e.priorUmid;
        }
        console.log(`Refused, as expected: ${message}`);
      }
      check('an identical repeat transfer is refused', threw, 'the second send succeeded - the guard did not fire');
      check('the refusal carries REPEAT_PAYMENT', code === 'REPEAT_PAYMENT', `got code ${code ?? '(none)'}, message: ${message}`);
      check(
        "the refusal names the first payment's umid",
        priorUmid === firstUmid,
        `expected priorUmid ${firstUmid}, got ${priorUmid ?? '(none)'}`,
      );
    }
  }

  // ---------------------------------------------------------------------
  // Summary
  // ---------------------------------------------------------------------
  section('Summary');
  console.log(`${passed} passed, ${failed} failed, ${skippedCount} skipped.`);
  if (outstanding.length > 0) {
    console.log('\nOUTSTANDING STATE - nothing here was left silently:');
    for (const note of outstanding) console.log(`  - ${note}`);
  }
  if (failed > 0) {
    console.error(`\n${failed} e2e check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nAll e2e checks passed (or skipped with a reason - see above).');
  }
}

main().catch((e: unknown) => {
  console.error('\nFATAL:', e instanceof Error ? e.stack ?? e.message : String(e));
  process.exitCode = 1;
});
