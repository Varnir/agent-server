/**
 * LIVE end-to-end proof of PER-ASSET `AssetRule.coSignOver`, and of the
 * key-permission matrix, against a REAL Varnir network.
 *
 * THIS DOES NOT RUN AS PART OF `pnpm test`, which stays green and offline in
 * CI. It is also NOT the same test as `e2e.ts`: that one drives a PRE-BUILT,
 * FUNDED fixture through the money path twice (tool layer and SDK) and is
 * about layer agreement. This one BUILDS ITS OWN fixture from nothing and is
 * about what the CONTRACT decides. Run it explicitly:
 *
 *   AGENT_E2E_POLICY=1 pnpm --filter @varnir/agent-server test:e2e-policy
 *
 * Without `AGENT_E2E_POLICY` it prints what to set and exits 0 - minting a
 * real identity on a real network is not something a bare `tsx` invocation
 * should do by accident. Every wait below is bounded, so it never hangs.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS COSTS NOTHING, AND WHY THAT IS NOT A SHORTCUT
 * ---------------------------------------------------------------------------
 * Varnir.CryptoTransfer's co-sign check (search that contract for
 * `policyCoSignOver`) sets `requiresTreasury` and RETURNS from vote()
 * immediately:
 *
 *     policyCoSignOver != null && getBN(policyCoSignOver).gte(0) &&
 *     policyAmount.gt(getBN(policyCoSignOver))
 *       ? (this.requiresTreasury = true, resolve(true))
 *
 * That return is BEFORE the entry switch at the bottom of vote(), so
 * voteGasFree - and with it `hasValidSchemaObject` plus the
 * `Part-Balance to low` check - is never reached; and commit()'s
 * `if (this.requiresTreasury)` branch writes the proposal stream without ever
 * consulting a balance. The contract says so itself, next to the treasury
 * block: "No need to run any additional checks at this point such as balances
 * as it may change anyway".
 *
 * So an OVER-threshold transfer raises a proposal on an asset the identity
 * holds nothing of, and that gives a clean two-way signal on an empty
 * identity:
 *
 *   held (a proposal came back)     -> the threshold FIRED
 *   INSUFFICIENT_BALANCE            -> the threshold did NOT fire; the
 *                                      transfer got PAST the policy block and
 *                                      died at `Part-Balance to low : 0 < n`
 *
 * Both outcomes are evidence, and neither needs money. What money WOULD buy is
 * the settlement half - "and then the funds actually moved" - which is skipped
 * with that exact reason rather than weakened into something an empty identity
 * can pass.
 *
 * ---------------------------------------------------------------------------
 * THE BUG THIS GUARDS
 * ---------------------------------------------------------------------------
 * `coSignOver` compares a RAW smallest-unit integer. Before it existed
 * per-asset, one integer on `SpendPolicy.coSignOver` had to serve every asset
 * a key governed - and '1000000' is 1 TRX (6dp) AND 0.000000000001 tBNB (18dp)
 * at the same time. Arm it for TRX and every tBNB transfer is held; arm it for
 * tBNB and no TRX transfer ever is. Section 4 sends the SAME raw integer on
 * both assets and requires OPPOSITE verdicts, which is the thing a single
 * global value cannot produce.
 *
 * ---------------------------------------------------------------------------
 * WHAT IT LEAVES BEHIND
 * ---------------------------------------------------------------------------
 * A fresh identity, its keys (printed to stdout AND written to
 * `.env.e2e-policy`, mode 600 - Falcon private keys are unrecoverable), and
 * nothing else: every proposal it raises is voided at the end, and anything it
 * could not retire is reported through `outstanding` rather than stranded
 * silently. Seven were stranded on the old fixture in one afternoon.
 */
import {
  VarnirClient,
  VarnirError,
  chainConfig,
  fromRawAmount,
  onWirePublicKey,
} from '@varnir/chain-client';
import type {
  AssetRule,
  SpendPolicy,
  VarnirChainInput,
  VarnirLedgerKey,
  VarnirNetwork,
  VarnirWallet,
} from '@varnir/chain-client';
import {chmodSync, writeFileSync} from 'node:fs';

// ---------------------------------------------------------------------------
// 0. Opt-in gate
// ---------------------------------------------------------------------------

if (!process.env.AGENT_E2E_POLICY?.trim()) {
  console.log('SKIPPED: this live test MINTS A NEW IDENTITY on a real Varnir network.');
  console.log('Set AGENT_E2E_POLICY=1 to run it. Optional: AGENT_E2E_POLICY_NETWORK (default "testnet").');
  console.log("It needs no funded fixture and no money - see this file's header for why.");
  console.log('This is not a failure - the suite is off by default so `pnpm test` stays green and offline.');
  process.exit(0);
}

const NETWORK = (process.env.AGENT_E2E_POLICY_NETWORK?.trim() || 'testnet') as VarnirNetwork;
const KEY_FILE = new URL('../.env.e2e-policy', import.meta.url);

// ---------------------------------------------------------------------------
// Bookkeeping - same helpers, same vocabulary, as test/e2e.ts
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
    console.log(`PASS  ${behaviour}`);
  } else {
    failed++;
    console.error(`FAIL  ${behaviour}${detail ? ` - ${detail}` : ''}`);
  }
}

function skip(behaviour: string, reason: string): void {
  skippedCount++;
  console.log(`SKIP  ${behaviour} - ${reason}`);
}

// ---------------------------------------------------------------------------
// The two assets, read from the SDK's own tables rather than retyped
// ---------------------------------------------------------------------------

interface Asset {
  /** The alias a human types, and what `transferOnLedger` takes. */
  alias: VarnirChainInput;
  /** The ledger's own spelling - the half of the policy rule key before ':'. */
  ledgerCode: string;
  decimals: number;
  /** This asset's OWN co-sign threshold, in ITS OWN raw units. */
  coSignOverRaw: bigint;
  /** The policy rule key: '<ledgerCode>:#native'. */
  ruleKey: string;
}

function nativeAsset(alias: VarnirChainInput, coSignOverRaw: bigint): Asset {
  const {ledgerCode, nativeDecimals} = chainConfig(alias);
  return {alias, ledgerCode, decimals: nativeDecimals, coSignOverRaw, ruleKey: `${ledgerCode}:#native`};
}

// 1 TRX on Tron Nile (6dp) and 1 tBNB on BNB testnet (18dp). Deliberately the
// SAME human quantity at two scales twelve orders of magnitude apart, so the
// raw integers cannot both be right for one global field.
const TRX = nativeAsset('niles', 1_000_000n);
const BNB = nativeAsset('tbnb', 1_000_000_000_000_000_000n);

/** The raw integer used for the cross-scale regression in section 4. */
const CROSS_SCALE_RAW = 2_000_000n;

function human(asset: Asset, raw: bigint): string {
  return fromRawAmount(raw.toString(), asset.decimals);
}

function label(asset: Asset, behaviour: string): string {
  return `[${asset.ruleKey}] ${behaviour}`;
}

// ---------------------------------------------------------------------------
// Outcomes - ground truth, not any layer's vocabulary (see test/e2e.ts)
// ---------------------------------------------------------------------------

type Outcome =
  | {kind: 'sent'; umid: string}
  | {kind: 'held'; umid: string; proposalId: string}
  | {kind: 'refused'; code: string; detail: string};

/** A proposal this run raised, so this run can retire it rather than strand it. */
interface Raised {
  id: string;
  by: string;
  describe: string;
}

const raised: Raised[] = [];

function describeOutcome(out: Outcome): string {
  return out.kind === 'refused' ? `refused:${out.code}` : `${out.kind}:${out.umid}`;
}

function errorOf(e: unknown): {code: string; detail: string} {
  if (e instanceof VarnirError) return {code: e.code, detail: e.message};
  return {code: 'UNKNOWN', detail: e instanceof Error ? e.message : String(e)};
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// The one primitive every case below is built from
// ---------------------------------------------------------------------------

/** Bounded re-read for a proposal whose creating transaction has settled but whose stream the gateway had not caught up with. */
async function findProposalByUmid(client: VarnirClient, umid: string): Promise<{id: string} | null> {
  for (let attempt = 0; attempt < 4; attempt++) {
    await sleep(1_500);
    try {
      const pending = await client.listPendingApprovals();
      const match = pending.find((p) => p.umid === umid);
      if (match) return {id: match.id};
    } catch {
      // A failed read is not evidence either way; try again within the bound.
    }
  }
  return null;
}

/**
 * Attempts an L2 transfer of `amountRaw` of `asset` to `to`, and normalises
 * what it MEANT.
 *
 * `transferOnLedger` is the path used rather than `send`, deliberately: it
 * needs no L1 wallet, and it enters Varnir.CryptoTransfer as
 * `$entry: 'transfer'`, which is one of the three entries the policy block
 * guards (`sign`/`presign`/`transfer`) - so it exercises the same co-sign
 * check a withdrawal does.
 *
 * `transferOnLedger` resolves with `.proposal` when the ledger held it, but
 * that read is a single un-retried gateway fetch of a stream the transaction
 * has only just created (`findProposalAmong`). A lagging node therefore looks
 * exactly like "it went straight through". Since the identity holds nothing,
 * going straight through is impossible - so a resolve with no proposal is
 * re-checked against the identity's own `pendingTreasury` summary before being
 * believed, bounded to a few seconds.
 */
async function attemptTransfer(
  client: VarnirClient,
  asset: Asset,
  amountRaw: bigint,
  to: string,
): Promise<Outcome> {
  const amount = human(asset, amountRaw);
  try {
    const result = await client.transferOnLedger({to, chain: asset.alias, amount});
    if (result.proposal) return {kind: 'held', umid: result.umid, proposalId: result.proposal.id};
    const late = await findProposalByUmid(client, result.umid);
    if (late) return {kind: 'held', umid: result.umid, proposalId: late.id};
    return {kind: 'sent', umid: result.umid};
  } catch (e) {
    const {code, detail} = errorOf(e);
    return {kind: 'refused', code, detail};
  }
}

/** The over-threshold assertion: the ledger HELD it, and recorded a proposal to hold it with. */
async function expectHeld(
  behaviour: string,
  client: VarnirClient,
  asset: Asset,
  amountRaw: bigint,
  by: string,
  to: string,
): Promise<Outcome> {
  console.log(`  -> ${by}: ${human(asset, amountRaw)} ${asset.ledgerCode} (raw ${amountRaw}) on ${asset.ruleKey}...`);
  const out = await attemptTransfer(client, asset, amountRaw, to);
  console.log(`     outcome: ${describeOutcome(out)}`);
  check(behaviour, out.kind === 'held', `got ${describeOutcome(out)}${out.kind === 'refused' ? ` (${out.detail})` : ''}`);
  if (out.kind === 'held') {
    raised.push({id: out.proposalId, by, describe: `${human(asset, amountRaw)} ${asset.ledgerCode} to ${to}`});
  }
  return out;
}

/**
 * The under-threshold assertion: the ledger did NOT hold it.
 *
 * On an empty identity the proof of "not held" is INSUFFICIENT_BALANCE - the
 * transfer got past the policy block and died at the contract's own
 * `Part-Balance to low` check, which sits AFTER it. Any other refusal code
 * means something else stopped it before then and the case proved nothing, so
 * it fails rather than passes quietly.
 */
async function expectNotHeld(
  behaviour: string,
  client: VarnirClient,
  asset: Asset,
  amountRaw: bigint,
  by: string,
  to: string,
): Promise<Outcome> {
  console.log(`  -> ${by}: ${human(asset, amountRaw)} ${asset.ledgerCode} (raw ${amountRaw}) on ${asset.ruleKey}...`);
  const out = await attemptTransfer(client, asset, amountRaw, to);
  console.log(`     outcome: ${describeOutcome(out)}`);
  const notHeld = out.kind === 'sent' || (out.kind === 'refused' && out.code === 'INSUFFICIENT_BALANCE');
  check(
    behaviour,
    notHeld,
    out.kind === 'held'
      ? 'the ledger HELD it - the threshold fired when it should not have'
      : `got ${describeOutcome(out)}${out.kind === 'refused' ? ` (${out.detail})` : ''}; only INSUFFICIENT_BALANCE (or a real send) proves it cleared the policy block`,
  );
  if (out.kind === 'held') {
    raised.push({id: out.proposalId, by, describe: `${human(asset, amountRaw)} ${asset.ledgerCode} to ${to} (UNEXPECTED hold)`});
  }
  return out;
}

/** Asserts a call is refused with one specific `VarnirError.code` - not merely that something threw. */
async function expectRefusal(
  behaviour: string,
  expectedCode: string,
  run: () => Promise<unknown>,
  alsoRequire?: {of: (message: string) => boolean; described: string},
): Promise<void> {
  let threw = false;
  let code = '(not a VarnirError)';
  let message = '';
  try {
    await run();
  } catch (e) {
    threw = true;
    ({code, detail: message} = errorOf(e));
  }
  check(behaviour, threw && code === expectedCode, threw ? `threw ${code}: ${message}` : 'it did not throw at all');
  if (alsoRequire && threw) {
    check(`${behaviour} - ${alsoRequire.described}`, alsoRequire.of(message), message);
  }
}

// ---------------------------------------------------------------------------
// The fixture's key material
// ---------------------------------------------------------------------------

interface FixtureKey {
  name: string;
  envVar: string;
  privateKeyHex: string;
  publicKeyHex: string;
  /** The untagged on-wire public key, which is what `listLedgerKeys()` reports. */
  wirePublicKey: string;
}

function mintKey(name: string, envVar: string): FixtureKey {
  const pair = VarnirClient.generateKey();
  return {
    name,
    envVar,
    privateKeyHex: pair.privateKeyHex,
    publicKeyHex: pair.publicKeyHex,
    wirePublicKey: onWirePublicKey(pair.publicKeyHex).publicKey,
  };
}

function writeKeyFile(identity: string, keys: FixtureKey[]): void {
  const body = [
    '# Generated by test/e2e-policy-matrix.ts. Mode 600, gitignored.',
    '# Falcon private keys are UNRECOVERABLE - this file is the only copy.',
    `AGENT_E2E_POLICY_NETWORK=${NETWORK}`,
    `AGENT_E2E_POLICY_IDENTITY=${identity}`,
    ...keys.map((k) => `${k.envVar}=${k.privateKeyHex}`),
    '',
  ].join('\n');
  writeFileSync(KEY_FILE, body, {mode: 0o600});
  // `mode` on writeFileSync applies at CREATION only - an existing file keeps
  // whatever permissions it already had, so a second run would quietly write
  // fresh Falcon private keys into a world-readable file left behind by the
  // first. chmod unconditionally rather than trusting the create path.
  chmodSync(KEY_FILE, 0o600);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // -----------------------------------------------------------------------
  // 1. Mint the fixture with the SDK - no browser, nothing pre-existing
  // -----------------------------------------------------------------------
  section('1. Mint a fresh identity and its keys (SDK only)');
  console.log(`Network: ${NETWORK}`);
  console.log(`Assets under test: ${TRX.ruleKey} (${TRX.decimals}dp) and ${BNB.ruleKey} (${BNB.decimals}dp)`);
  check(
    "chainConfig resolves both ledger codes and decimals from the SDK's own table",
    TRX.ledgerCode === 'TRX-NILE' && TRX.decimals === 6 && BNB.ledgerCode === 'tBNB' && BNB.decimals === 18,
    `${TRX.ruleKey}/${TRX.decimals} and ${BNB.ruleKey}/${BNB.decimals}`,
  );

  const ownerKey = mintKey('owner', 'AGENT_E2E_POLICY_OWNER_PRIVATE_KEY');
  const agentKey = mintKey('agent', 'AGENT_E2E_POLICY_AGENT_PRIVATE_KEY');
  const exemptKey = mintKey('exempt-agent', 'AGENT_E2E_POLICY_EXEMPT_PRIVATE_KEY');
  const verifierKey = mintKey('verifier', 'AGENT_E2E_POLICY_VERIFIER_PRIVATE_KEY');
  const dualKey = mintKey('dual', 'AGENT_E2E_POLICY_DUAL_PRIVATE_KEY');
  const readonlyKey = mintKey('readonly', 'AGENT_E2E_POLICY_READONLY_PRIVATE_KEY');
  const offledgerKey = mintKey('offledger', 'AGENT_E2E_POLICY_OFFLEDGER_PRIVATE_KEY');
  const allKeys = [ownerKey, agentKey, exemptKey, verifierKey, dualKey, readonlyKey, offledgerKey];

  // Written BEFORE the first network call. The identity is sha256(publicKey +
  // streamName) and so is computable locally, which means nothing here depends
  // on onboarding having succeeded - a crash mid-run still leaves every
  // private key on disk rather than only in a terminal scrollback.
  const identity = VarnirClient.computeIdentity(ownerKey.wirePublicKey);
  writeKeyFile(identity, allKeys);
  console.log(`Key material written to ${KEY_FILE.pathname} (mode 600) before any network call.`);
  console.log(`Identity (computed locally): ${identity}`);

  const owner = await VarnirClient.onboard({privateKeyHex: ownerKey.privateKeyHex, network: NETWORK});
  check('onboard() mints the identity the local computation predicted', await owner.identityExists(identity), identity);

  // -----------------------------------------------------------------------
  // The policies. This is the whole point of the exercise.
  // -----------------------------------------------------------------------

  /**
   * ONE policy, TWO assets, a per-asset threshold on each denominated in its
   * OWN scale, and NO top-level `coSignOver` at all.
   *
   * Previously inexpressible: the deprecated `SpendPolicy.coSignOver` compares
   * one integer against every asset's raw amount, so '1000000' would mean 1
   * TRX and 0.000000000001 tBNB simultaneously. Section 4 is where that
   * matters.
   */
  const agentPolicy: SpendPolicy = {
    version: 1,
    assetsAllowlisted: true,
    rules: {
      [TRX.ruleKey]: {coSignOver: TRX.coSignOverRaw.toString()} satisfies AssetRule,
      [BNB.ruleKey]: {coSignOver: BNB.coSignOverRaw.toString()} satisfies AssetRule,
    },
  };

  /**
   * The exemption case, and the one thing a global field CANNOT express at
   * all: a top-level `coSignOver` that IS armed, one asset carrying a
   * per-asset '-1' that beats it, and another asset with no per-asset value
   * that falls back to it and stays armed.
   *
   * The contract's read is
   * `rule.coSignOver != null ? rule.coSignOver : agentPolicy.coSignOver`, and
   * the arming test is `>= 0` - so PRESENT beats absent even when the present
   * value is '-1', and '-1' reads as never.
   *
   * `assetsAllowlisted` is deliberately NOT set here: an asset with no rule
   * object at all is what reaches the top-level fallback, and with the
   * allowlist on it would be rejected as POLICY_ASSET_DENIED before ever
   * getting there.
   */
  const exemptPolicy: SpendPolicy = {
    version: 1,
    coSignOver: TRX.coSignOverRaw.toString(), // DEPRECATED top-level, armed at 1e6 raw
    rules: {
      [TRX.ruleKey]: {coSignOver: '-1'} satisfies AssetRule, // present '-1' -> exempt
      // tBNB deliberately has NO rule, so it falls back to the armed top-level.
    },
  };

  /** The dual key needs a policy of its own to be able to RAISE a proposal - see section 6. */
  const dualPolicy: SpendPolicy = {
    version: 1,
    assetsAllowlisted: true,
    rules: {[TRX.ruleKey]: {coSignOver: TRX.coSignOverRaw.toString()} satisfies AssetRule},
  };

  console.log('\nAttaching keys (each is one owner-signed Varnir.Keys transaction)...');
  // `approvalThreshold: '-1'` on both confirming keys is load-bearing. It sets
  // the identity's own `requiresTreasury` to "never", so the identity's
  // BLANKET treasury hold is off and every hold below is attributable to the
  // signing key's own coSignOver rather than to the identity gating
  // everything. Omitting it defaults to '0', which holds every send
  // unconditionally and would make all of section 3 pass for the wrong reason.
  await owner.addKey({publicKeyHex: agentKey.publicKeyHex, role: 'proposer', policy: agentPolicy});
  await owner.addKey({publicKeyHex: exemptKey.publicKeyHex, role: 'proposer', policy: exemptPolicy});
  await owner.addKey({publicKeyHex: verifierKey.publicKeyHex, role: 'verifier', approvalThreshold: '-1'});
  await owner.addKey({publicKeyHex: dualKey.publicKeyHex, role: 'dual', approvalThreshold: '-1', policy: dualPolicy});
  await owner.addKey({publicKeyHex: readonlyKey.publicKeyHex, role: 'readonly'});
  await owner.addKey({publicKeyHex: offledgerKey.publicKeyHex, role: 'offledger', scopes: ['read']});

  // -----------------------------------------------------------------------
  // 2. Read the fixture back off the ledger before trusting it
  // -----------------------------------------------------------------------
  section('2. Read the attached keys back off the ledger');
  // listLedgerKeys joins two INDEPENDENT gateway reads (authorities from the
  // meta doc, restrictions from the state stream) which may be served by
  // different nodes at different points in time - so a key can come back
  // present with `policy: null` right after addKey. Bounded poll until the
  // policies land, rather than asserting against a half-propagated read.
  let ledgerKeys: VarnirLedgerKey[] = [];
  for (let attempt = 0; attempt < 10; attempt++) {
    ledgerKeys = await owner.listLedgerKeys();
    const agentSeen = ledgerKeys.find((k) => k.publicKey === agentKey.wirePublicKey);
    const exemptSeen = ledgerKeys.find((k) => k.publicKey === exemptKey.wirePublicKey);
    if (ledgerKeys.length >= allKeys.length && agentSeen?.policy && exemptSeen?.policy) break;
    await sleep(2_000);
  }

  function attached(key: FixtureKey): VarnirLedgerKey | undefined {
    return ledgerKeys.find((k) => k.publicKey === key.wirePublicKey);
  }

  const expectedRoles: Array<[FixtureKey, VarnirLedgerKey['role'], number]> = [
    [ownerKey, 'owner', 100],
    [agentKey, 'proposer', 0],
    [exemptKey, 'proposer', 0],
    [verifierKey, 'verifier', 80],
    [dualKey, 'dual', 80],
    [readonlyKey, 'readonly', 0],
    [offledgerKey, 'offledger', 0],
  ];
  for (const [key, role, stake] of expectedRoles) {
    const seen = attached(key);
    check(
      `the ${key.name} key is attached as role '${role}' at stake ${stake}`,
      seen?.role === role && seen?.stake === stake,
      seen ? `got role '${seen.role}' at stake ${seen.stake}` : 'not attached at all',
    );
  }

  const agentOnLedger = attached(agentKey);
  check(
    "the agent key's stored policy carries a per-asset coSignOver on BOTH assets and NO top-level one",
    agentOnLedger?.policy?.coSignOver === undefined &&
      agentOnLedger?.policy?.rules?.[TRX.ruleKey]?.coSignOver === TRX.coSignOverRaw.toString() &&
      agentOnLedger?.policy?.rules?.[BNB.ruleKey]?.coSignOver === BNB.coSignOverRaw.toString(),
    JSON.stringify(agentOnLedger?.policy),
  );
  console.log(`agent policy as stored:  ${JSON.stringify(agentOnLedger?.policy)}`);
  console.log(`exempt policy as stored: ${JSON.stringify(attached(exemptKey)?.policy)}`);

  const identityStream = await owner.getIdentityStream();
  check(
    "the identity's own requiresTreasury is '-1', so no BLANKET hold can be mistaken for a policy hold",
    String(identityStream.requiresTreasury) === '-1',
    String(identityStream.requiresTreasury),
  );

  const agent = new VarnirClient({privateKeyHex: agentKey.privateKeyHex, identity, network: NETWORK});
  const exempt = new VarnirClient({privateKeyHex: exemptKey.privateKeyHex, identity, network: NETWORK});
  const verifier = new VarnirClient({privateKeyHex: verifierKey.privateKeyHex, identity, network: NETWORK});
  const dual = new VarnirClient({privateKeyHex: dualKey.privateKeyHex, identity, network: NETWORK});
  const readonly = new VarnirClient({privateKeyHex: readonlyKey.privateKeyHex, identity, network: NETWORK});
  const offledger = new VarnirClient({privateKeyHex: offledgerKey.privateKeyHex, identity, network: NETWORK});

  // The recipient is the identity itself - a self-transfer. The point here is
  // which side of the policy block the transaction dies on, and that is
  // decided in vote() before the recipient is ever credited.
  const to = identity;

  // -----------------------------------------------------------------------
  // 3. Each asset's own threshold, at its own scale
  // -----------------------------------------------------------------------
  section('3. Each asset is judged at its OWN scale (one policy, two assets)');
  const heldForMatrix: Record<string, string | undefined> = {};
  for (const asset of [TRX, BNB]) {
    console.log(
      `\n${asset.ruleKey}: coSignOver = ${asset.coSignOverRaw} raw (= ${human(asset, asset.coSignOverRaw)} ${asset.ledgerCode})`,
    );
    const over = await expectHeld(
      label(asset, 'one raw unit OVER its own coSignOver is HELD'),
      agent,
      asset,
      asset.coSignOverRaw + 1n,
      'agent',
      to,
    );
    if (over.kind === 'held') heldForMatrix[asset.ruleKey] = over.proposalId;

    await expectNotHeld(
      label(asset, 'one raw unit UNDER its own coSignOver is NOT held'),
      agent,
      asset,
      asset.coSignOverRaw - 1n,
      'agent',
      to,
    );
  }

  // -----------------------------------------------------------------------
  // 4. The regression: ONE raw integer, TWO opposite verdicts
  // -----------------------------------------------------------------------
  section('4. The cross-scale regression a single global coSignOver cannot survive');
  console.log(
    `Sending the SAME raw integer - ${CROSS_SCALE_RAW} - on both assets.\n` +
      `  on ${TRX.ruleKey} that is ${human(TRX, CROSS_SCALE_RAW)} ${TRX.ledgerCode}, OVER its ${TRX.coSignOverRaw} threshold\n` +
      `  on ${BNB.ruleKey} that is ${human(BNB, CROSS_SCALE_RAW)} ${BNB.ledgerCode}, far UNDER its ${BNB.coSignOverRaw} threshold\n` +
      'Under the old GLOBAL SpendPolicy.coSignOver both would be judged by one integer:\n' +
      `  global '${TRX.coSignOverRaw}' (armed for TRX) would have HELD the tBNB transfer too - a dust\n` +
      `    payment of ${human(BNB, CROSS_SCALE_RAW)} tBNB queued for a human co-signature, for ever.\n` +
      `  global '${BNB.coSignOverRaw}' (armed for tBNB) would have let the ${human(TRX, CROSS_SCALE_RAW)} TRX\n` +
      '    transfer straight through - the threshold armed, and silently inert on the other asset.\n' +
      'Neither is a tuning mistake; one integer cannot be right for 6dp and 18dp at once.',
  );
  const crossHeld = await expectHeld(
    `[cross-scale] raw ${CROSS_SCALE_RAW} on ${TRX.ruleKey} is HELD by the TRX rule`,
    agent,
    TRX,
    CROSS_SCALE_RAW,
    'agent',
    to,
  );
  const crossNotHeld = await expectNotHeld(
    `[cross-scale] the IDENTICAL raw ${CROSS_SCALE_RAW} on ${BNB.ruleKey} is NOT held, because the tBNB rule governs it`,
    agent,
    BNB,
    CROSS_SCALE_RAW,
    'agent',
    to,
  );
  check(
    '[cross-scale] the same raw integer produced OPPOSITE verdicts on the two assets in ONE policy',
    crossHeld.kind === 'held' && crossNotHeld.kind !== 'held',
    `${TRX.ruleKey}: ${describeOutcome(crossHeld)} / ${BNB.ruleKey}: ${describeOutcome(crossNotHeld)}`,
  );

  // -----------------------------------------------------------------------
  // 5. A per-asset '-1' beats an armed top-level value
  // -----------------------------------------------------------------------
  section("5. A per-asset '-1' exempts ONE asset while the other stays armed");
  console.log(
    `The exempt key's policy: top-level coSignOver '${TRX.coSignOverRaw}' (ARMED), ` +
      `${TRX.ruleKey} -> coSignOver '-1', ${BNB.ruleKey} -> no rule at all.\n` +
      `Both transfers below are raw ${CROSS_SCALE_RAW}, i.e. OVER that top-level value, ` +
      'so a policy carrying only the global field would hold BOTH.',
  );
  await expectNotHeld(
    `[${TRX.ruleKey}] a per-asset '-1' beats the ARMED top-level coSignOver - not held`,
    exempt,
    TRX,
    CROSS_SCALE_RAW,
    'exempt-agent',
    to,
  );
  await expectHeld(
    `[${BNB.ruleKey}] the asset with no per-asset value still falls back to the armed top-level - HELD`,
    exempt,
    BNB,
    CROSS_SCALE_RAW,
    'exempt-agent',
    to,
  );

  // -----------------------------------------------------------------------
  // 6. The key-permission matrix, live
  // -----------------------------------------------------------------------
  section('6. Key-permission matrix (every refusal asserted on its specific VarnirError.code)');

  const matrixProposalId = heldForMatrix[TRX.ruleKey];
  const secondProposalId = crossHeld.kind === 'held' ? crossHeld.proposalId : undefined;

  // --- who may MOVE FUNDS at all -------------------------------------------
  // Both of these are refused by the CONTRACT, on the signing key's LABEL, at
  // the very top of vote() - before the void branch, before the policy block,
  // and regardless of stake. Live transactions, not SDK pre-checks.
  console.log('\nFund movement by role:');
  await expectRefusal(
    'the readonly key is refused any fund movement (by role, at the top of vote())',
    'NOT_OWNER',
    () => readonly.transferOnLedger({to, chain: TRX.alias, amount: human(TRX, 1n)}),
    {of: (m) => m.toLowerCase().includes('read only'), described: 'and the ledger names the read-only gate'},
  );
  await expectRefusal(
    'the offledger key is refused any fund movement',
    'NOT_OWNER',
    () => offledger.transferOnLedger({to, chain: TRX.alias, amount: human(TRX, 1n)}),
    {of: (m) => m.toLowerCase().includes('off-ledger key'), described: 'and the ledger names the off-ledger gate'},
  );
  // A verify-only key has the stake to confirm but is refused initiating a
  // transfer of its own - "A verifier key cannot raise transfers", which
  // errors.ts buckets as TREASURY_GATED.
  await expectRefusal(
    'the verifier key (stake 80) cannot RAISE a transfer of its own',
    'TREASURY_GATED',
    () => verifier.transferOnLedger({to, chain: TRX.alias, amount: human(TRX, 1n)}),
  );

  // --- who may CONFIRM ------------------------------------------------------
  console.log('\nConfirming:');
  if (!matrixProposalId) {
    skip('the confirm half of the permission matrix', 'no proposal was raised in section 3 to act on');
  } else {
    console.log(`Acting on proposal ${matrixProposalId}, raised by the AGENT key.`);
    // Stake 0. The insufficient-authority guard trips before the
    // self-confirmation one, so this key could not confirm ANY proposal - its
    // own or anyone else's.
    await expectRefusal(
      'the agent key (proposer, stake 0) cannot confirm its OWN proposal',
      'NOT_OWNER',
      () => agent.confirmTransfer(matrixProposalId),
    );
    // Stake 0 AND role readonly. The message has to name the ROLE, not the
    // stake: a legacy read-only key carries stake 9000 and would pass a bare
    // `stake >= 80` test, which is exactly the bug hasTreasuryAuthority exists
    // to prevent.
    await expectRefusal(
      'the readonly key cannot confirm - refused by ROLE, not by stake',
      'NOT_OWNER',
      () => readonly.confirmTransfer(matrixProposalId),
      {
        of: (m) => m.includes("role 'readonly'") && m.includes('regardless of stake'),
        described: 'and the refusal cites the role, not the stake',
      },
    );
    await expectRefusal(
      'the offledger key cannot confirm - refused by ROLE, not by stake',
      'NOT_OWNER',
      () => offledger.confirmTransfer(matrixProposalId),
      {
        of: (m) => m.includes("role 'offledger'") && m.includes('regardless of stake'),
        described: 'and the refusal cites the role, not the stake',
      },
    );
    await expectRefusal('the readonly key cannot void either', 'NOT_OWNER', () =>
      readonly.voidTransfer(matrixProposalId),
    );
  }

  // Separation of duties for a key that CAN confirm: the dual key raises its
  // own proposal (its policy is what lets it) and is then refused confirming
  // it. The verifier key cannot be used for this - it is refused raising at
  // all, above - which is why the fixture carries a dual key as well.
  const dualHeld = await expectHeld(
    'the dual key (stake 80, with a policy) can RAISE a proposal of its own',
    dual,
    TRX,
    CROSS_SCALE_RAW,
    'dual',
    to,
  );
  if (dualHeld.kind === 'held') {
    const dualProposalId = dualHeld.proposalId;
    await expectRefusal(
      'a stake-80 key that CAN confirm still cannot confirm the proposal IT raised (separation of duties)',
      'TREASURY_GATED',
      () => dual.confirmTransfer(dualProposalId),
      {of: (m) => m.toLowerCase().includes('own proposal'), described: 'and the refusal names self-confirmation'},
    );
  } else {
    skip(
      'a stake-80 key cannot confirm the proposal it raised',
      'the dual key raised no proposal to attempt this against',
    );
  }

  // --- who CAN confirm, and the agent's one positive power ------------------
  // A positive confirm submits a real transaction that EXECUTES the transfer.
  // On this freshly-minted identity the L2 balance is zero, so it reaches the
  // contract's balance check and dies there - which is itself the proof that
  // the AUTHORITY gate accepted it, since an unauthorised key never gets that
  // far (NOT_OWNER / TREASURY_GATED are raised before anything is submitted).
  // The settlement half genuinely needs funding and is skipped, not weakened.
  console.log('\nPositive confirms (authority accepted -> reaches the balance check):');
  let wallet: VarnirWallet | undefined;
  try {
    wallet = await owner.getWallet(TRX.alias, {waitForIndex: false});
    console.log(`Claimed a ${TRX.alias} wallet for the confirm path: ${wallet.address}`);
  } catch (e) {
    console.log(`Could not claim a ${TRX.alias} wallet: ${e instanceof Error ? e.message : String(e)}`);
  }

  async function expectAuthorityAccepted(
    behaviour: string,
    client: VarnirClient,
    proposalId: string,
  ): Promise<void> {
    if (!wallet) {
      skip(behaviour, `confirmTransfer names one of this identity's wallets on ${TRX.alias}, and none could be claimed`);
      return;
    }
    try {
      const result = await client.confirmTransfer(proposalId, {wallet});
      check(behaviour, typeof result.umid === 'string' && result.umid.length > 0, JSON.stringify(result));
      check(`${behaviour} - and the transfer EXECUTES (this identity turned out to be funded)`, true);
    } catch (e) {
      const {code, detail} = errorOf(e);
      check(
        behaviour,
        code === 'INSUFFICIENT_BALANCE',
        code === 'NOT_OWNER' || code === 'TREASURY_GATED'
          ? `refused for AUTHORITY (${code}): ${detail}`
          : `expected INSUFFICIENT_BALANCE (the proof it cleared the authority gate and reached the contract's balance check), got ${code}: ${detail}`,
      );
      if (code === 'INSUFFICIENT_BALANCE') {
        skip(
          `${behaviour} - and the funds actually move`,
          'this run mints its own identity, which holds no L2 balance; proving settlement needs a funded fixture and is not faked here',
        );
      }
    }
  }

  if (matrixProposalId) {
    await expectAuthorityAccepted(
      'the verifier key (stake 80) CAN confirm a proposal it did not raise',
      verifier,
      matrixProposalId,
    );
  } else {
    skip('the verifier key CAN confirm a proposal it did not raise', 'no proposal was raised to confirm');
  }
  if (secondProposalId) {
    // The stake-100 owner used to be excluded from the confirm branch
    // entirely - the one key with root authority over the identity could not
    // release a held payment while every stake-80 key could. That exclusion
    // was removed; this is the live proof it really was.
    await expectAuthorityAccepted(
      'the OWNER key (stake 100) CAN confirm a proposal it did not raise',
      owner,
      secondProposalId,
    );
  } else {
    skip('the OWNER key CAN confirm a proposal it did not raise', 'no second proposal was raised to confirm');
  }

  // The agent key's one positive power over the proposal it raised: it cannot
  // confirm, but it CAN void. Done here rather than in section 7 because it is
  // an assertion about the key, not about cleanup - section 7 then finds this
  // one already retired.
  const retired = new Set<string>();
  if (matrixProposalId) {
    try {
      const result = await agent.voidTransfer(matrixProposalId);
      const after = await agent.getTransferProposal(matrixProposalId);
      check(
        'the agent key CAN void the proposal it raised (it just cannot confirm it)',
        Boolean(after?.voidedBy) && !after?.approvedBy,
        `umid ${result.umid}, stream now ${JSON.stringify(after)}`,
      );
      if (after?.voidedBy) retired.add(matrixProposalId);
    } catch (e) {
      const {code, detail} = errorOf(e);
      check('the agent key CAN void the proposal it raised (it just cannot confirm it)', false, `${code}: ${detail}`);
    }
  } else {
    skip('the agent key CAN void the proposal it raised', 'no proposal was raised to void');
  }

  // -----------------------------------------------------------------------
  // 7. Retire everything else this run raised
  // -----------------------------------------------------------------------
  section('7. Void every other proposal this run raised');
  console.log(`Proposals raised by this run: ${raised.length}`);
  for (const p of raised) console.log(`  - ${p.id} (by ${p.by}): ${p.describe}`);
  // Voided with the OWNER key throughout: voidTransfer takes either the key
  // that raised the proposal or any key with treasury authority, and the owner
  // (stake 100, role 'owner') qualifies for every one of them - so a single
  // client retires the lot. Voiding moves no money and cannot: vote() returns
  // on a void before it reaches any amount logic.
  for (const p of raised) {
    if (retired.has(p.id)) continue;
    try {
      const result = await owner.voidTransfer(p.id);
      const after = await owner.getTransferProposal(p.id);
      check(
        `the proposal raised by ${p.by} (${p.describe}) is voided - terminal, no money moved`,
        Boolean(after?.voidedBy) && !after?.approvedBy,
        `umid ${result.umid}, stream now ${JSON.stringify(after)}`,
      );
      retired.add(p.id);
    } catch (e) {
      const {code, detail} = errorOf(e);
      check(
        `the proposal raised by ${p.by} (${p.describe}) is voided - terminal, no money moved`,
        false,
        `${code}: ${detail}`,
      );
      outstanding.push(
        `proposal ${p.id} (${p.describe}, raised by the ${p.by} key on identity ${identity}) could NOT be voided: ${code}: ${detail}. ` +
          `No funds moved by it - it is held and will never settle without a co-signing key. Void it with the owner key in ${KEY_FILE.pathname}.`,
      );
    }
  }
  for (const p of raised) {
    if (retired.has(p.id) || outstanding.some((note) => note.includes(p.id))) continue;
    outstanding.push(
      `proposal ${p.id} (${p.describe}, raised by the ${p.by} key on identity ${identity}) was neither confirmed nor voided. Retire it with the owner key.`,
    );
  }

  // -----------------------------------------------------------------------
  // The key material - printed as well as written, per this file's header
  // -----------------------------------------------------------------------
  section('Fixture key material (Falcon private keys are UNRECOVERABLE)');
  console.log(`Identity: ${identity}`);
  console.log(`Also written to ${KEY_FILE.pathname} (mode 600, gitignored).`);
  for (const key of allKeys) {
    console.log(`\n  ${key.name}`);
    console.log(`    ${key.envVar}=${key.privateKeyHex}`);
    console.log(`    public (on-wire): ${key.wirePublicKey}`);
  }

  // -----------------------------------------------------------------------
  // Summary
  // -----------------------------------------------------------------------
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
  console.error('\nFATAL:', e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exitCode = 1;
});
