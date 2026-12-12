import type {VarnirLedgerKey} from '@varnir/chain-client';
import {samePublicKey} from './key-match.js';

/**
 * The whole security argument for this server is that the on-ledger spending
 * policy is the hard bound on what a connected assistant can do. That argument
 * holds ONLY if the key in VARNIR_PRIVATE_KEY is a policy-scoped agent key.
 *
 * Nothing stops an operator pasting their owner key into the environment, and
 * the result would appear to work perfectly while having unbounded authority
 * over the identity. So at boot we read our own key off the ledger and check
 * what it actually is.
 *
 * This is defence in depth, not the bound itself - the contracts remain the
 * real enforcement. Its value is catching the single most likely operator
 * mistake before it can cost money.
 */
export type GuardMode = 'writes' | 'read-only' | 'refuse';

export interface KeyClassification {
  mode: GuardMode;
  reason: string;
}

/**
 * `onWirePublicKey` MUST be the UNTAGGED on-wire value - i.e.
 * `onWirePublicKey(privateKeyHex).publicKey`, NOT `publicKeyForPrivateKey()`,
 * which tags PQ keys as `falcon-512:<pk>` and would never match what
 * `listLedgerKeys()` reports. See key-match.ts.
 */
export function classifyKey(
  keys: VarnirLedgerKey[],
  onWirePublicKey: string,
  allowUnscoped: boolean,
): KeyClassification {
  const mine = keys.find(k => samePublicKey(k.publicKey, onWirePublicKey));

  if (!mine) {
    // Not a degradation: this key could not sign anything on this identity at
    // all, so every write would fail later anyway. Fail loudly and early.
    return {
      mode: 'refuse',
      reason:
        'This key is not attached to VARNIR_IDENTITY on the ledger. Check that VARNIR_PRIVATE_KEY and VARNIR_IDENTITY belong together, and that the key has not been revoked.',
    };
  }

  // An authority past its own `expire` (Activeledger 4.8.0+) is filtered out by
  // the engine BEFORE any signature is checked, so this key can no longer sign
  // anything on this identity - the same position as the `!mine` case above,
  // and refused the same way rather than degraded to read-only. Without this
  // the server boots cheerfully, advertises its write tools, and fails at the
  // first spend with an opaque ledger rejection.
  //
  // `isExpired` is the SDK's own computation (`VarnirLedgerKey.isExpired`,
  // transcribing the engine's `isAuthorityExpired`), so no second reading of
  // `expire` exists here to drift from it. A key with NO `expire` never
  // expires - that is the engine's rule and it covers almost every key on the
  // network; it is the opposite of a treasury proposal's `expiresAt`.
  //
  // Deliberately NOT overridable by VARNIR_ALLOW_UNSCOPED_KEY. That flag exists
  // to let an operator accept a RISK they understand; it cannot make a key the
  // ledger refuses work, any more than it can resurrect a key that was removed.
  if (mine.isExpired) {
    return {
      mode: 'refuse',
      reason: `This key's authority on VARNIR_IDENTITY expired${mine.expire ? ` on ${mine.expire}` : ''}. The ledger drops an expired authority before it checks any signature, so it can no longer sign anything. Add the key to the identity again with a later expiry in the scanner, or use another key.`,
    };
  }

  if (mine.isOwner || mine.role === 'owner') {
    if (allowUnscoped) {
      return {mode: 'writes', reason: 'Running with the identity OWNER key because VARNIR_ALLOW_UNSCOPED_KEY is set.'};
    }
    return {
      mode: 'read-only',
      reason:
        'This is the identity OWNER key, which carries no spending policy - an assistant holding it would have unbounded authority over your funds. Starting read-only. Mint a policy-scoped agent key in the scanner and use that instead, or set VARNIR_ALLOW_UNSCOPED_KEY=i-understand.',
    };
  }

  if (mine.role === 'readonly') {
    return {
      mode: 'read-only',
      reason:
        'This key is a read-only key by ledger design - it carries a 9000 stake that gates read-only access, and the money contracts refuse it write access regardless of any spend policy. A spend policy on this key cannot grant write ability. Mint a proposer or dual key carrying a spend policy in the scanner instead.',
    };
  }

  if (mine.role === 'offledger') {
    return {
      mode: 'read-only',
      reason:
        'This is an off-ledger key - the money contracts refuse it any fund movement regardless of any spend policy. A spend policy on this key is inert and will not grant write ability. Mint a proposer or dual key carrying a spend policy in the scanner instead.',
    };
  }

  if (mine.role === 'verifier') {
    return {
      mode: 'read-only',
      reason:
        'This is a verifier key - the money contracts refuse it outright ("A verifier key cannot raise transfers") regardless of any spend policy. A spend policy on this key cannot grant write ability. Mint a proposer or dual key carrying a spend policy in the scanner instead.',
    };
  }

  if (!mine.policy) {
    if (allowUnscoped) {
      return {mode: 'writes', reason: 'Running with a key that carries no spend policy because VARNIR_ALLOW_UNSCOPED_KEY is set.'};
    }
    return {
      mode: 'read-only',
      reason:
        'This key carries no on-ledger spend policy, so nothing would bound what a connected assistant could spend. Starting read-only. Add a spend policy to the key in the scanner, or set VARNIR_ALLOW_UNSCOPED_KEY=i-understand.',
    };
  }

  return {mode: 'writes', reason: 'Scoped agent key with an on-ledger spend policy.'};
}

/** A refusal shaped like ToolFailure (tool-error.ts), returned before anything is signed. */
export interface MarketSpendRefusal {
  code: string;
  message: string;
  retryable: false;
  policy: true;
}

const refuse = (code: string, message: string): MarketSpendRefusal => ({code, message, retryable: false, policy: true});

/**
 * The spending-policy checks for a prediction-market write that spends collateral (an order's worst case, a mint, a
 * dispute bond), run by this server BEFORE anything is signed.
 *
 * Exchange orders have no check here: their give leg is checked on the ledger when they fill. Markets are different.
 * Varnir.Markets v1 (assertMayTrade) and the gateways' order intake refuse ANY key that carries a spending policy,
 * outright and fail closed, because the contract cannot yet count a market spend against the policy the way
 * Varnir.CryptoTransfer does. So for a policy-scoped key this always ends in a refusal. The per-asset rule is still
 * checked first, in Varnir.CryptoTransfer's order (asset allowlist, recipient allowlist, per-transaction cap, co-sign
 * threshold), so the user hears the most specific reason; only a spend inside every limit gets the contract's own
 * "markets are not available to a key with a spending policy" reason.
 *
 * A key with NO policy passes only when `allowUnscoped` (VARNIR_ALLOW_UNSCOPED_KEY) is set: the market's own caps
 * (maxOrder, maxPerUser) and the contract are then the only bounds. Without it, a key whose policy was removed after
 * boot (classifyKey ran with the policy present) is refused here rather than allowed uncapped.
 *
 * `key` null means this key's policy could not be read: refused, never treated as "no limits".
 * Amounts are raw collateral units. Matching is case-insensitive, as the contract matches.
 */
export function marketSpendRefusal(
  key: Pick<VarnirLedgerKey, 'policy'> | null,
  spend: {network: string; token: string; amountRaw: bigint; marketId: string},
  allowUnscoped: boolean,
): MarketSpendRefusal | null {
  if (!key) {
    return refuse('POLICY_UNKNOWN', "This server's own key was not found among this identity's ledger authorities, so its spending policy is unknown. Nothing was signed.");
  }
  const policy = key.policy;
  if (!policy) {
    if (allowUnscoped) return null;
    return refuse('POLICY_MISSING', "This key no longer carries a spending policy on the ledger, and VARNIR_ALLOW_UNSCOPED_KEY is not set, so nothing would bound this market write. Nothing was signed. Restore the key's policy, or restart the server so it re-checks the key.");
  }

  const net = spend.network.toLowerCase();
  const tok = spend.token.toLowerCase();
  const asset = `${spend.network}:${spend.token}`;
  const ruleKey = Object.keys(policy.rules ?? {}).find(k => {
    const sep = k.indexOf(':');
    return k.slice(0, sep).toLowerCase() === net && k.slice(sep + 1).toLowerCase() === tok;
  });
  const rule = ruleKey ? policy.rules![ruleKey]! : null;

  if (policy.assetsAllowlisted && !rule) {
    return refuse('POLICY_ASSET_DENIED', `This key's spending policy allows only listed assets, and the market's collateral ${asset} is not one of them. Nothing was signed.`);
  }
  if (Array.isArray(policy.recipients) && policy.recipients.length > 0
    && !policy.recipients.some(r => String(r).toLowerCase() === spend.marketId.toLowerCase())) {
    return refuse('POLICY_RECIPIENT_DENIED', `This key's spending policy only allows listed recipients, and market ${spend.marketId} is not one of them. Nothing was signed.`);
  }
  if (rule?.perTxMax != null && spend.amountRaw > BigInt(rule.perTxMax)) {
    return refuse('POLICY_PER_TX_EXCEEDED', `The worst-case cost, ${spend.amountRaw} raw units of ${asset}, is above this key's per-transaction limit of ${rule.perTxMax}. Nothing was signed.`);
  }
  const coSignOver = rule?.coSignOver != null ? rule.coSignOver : policy.coSignOver;
  if (coSignOver != null && BigInt(coSignOver) >= BigInt(0) && spend.amountRaw > BigInt(coSignOver)) {
    return refuse('POLICY_COSIGN_REQUIRED', `The worst-case cost, ${spend.amountRaw} raw units of ${asset}, is above this key's co-sign threshold of ${coSignOver}, and a market write cannot be held for a co-signature (Varnir.Markets v1 has no proposals). Nothing was signed.`);
  }
  return refuse('MARKETS_POLICY_KEY', "This key carries a spending policy, and Varnir.Markets v1 refuses every key with a spending policy for trading, minting and bonds (fail closed: the contract cannot yet count a market spend against the policy). The spend is within this key's limits, but the gateways and the ledger would refuse it. Nothing was signed. Cancelling, merging and redeeming still work with this key.");
}

/**
 * The spending-policy checks for paying a hub invoice from the balance (Varnir.CryptoTransfer `payinvoice`), run by this
 * server BEFORE anything is signed. The ledger checks the same rules itself (plan 2026-11-27, section 7: asset allowlist,
 * recipient allowlist = the invoice's creator identity, perTxMax, periodCap, coSignOver); this only refuses early with a
 * plain reason, and the ledger stays the authority.
 *
 * Unlike marketSpendRefusal, an amount over the co-sign threshold is NOT a refusal: the ledger turns it into a proposal,
 * so `coSign: true` is returned and the tool still sends, then reports the proposal. What this cannot check is what
 * remains of a rolling periodCap (not readable): only an invoice larger than the whole cap is refused here, the rest is
 * the ledger's. `key` null (policy unreadable) and a missing policy without VARNIR_ALLOW_UNSCOPED_KEY are refused
 * (conservative). Matching is case-insensitive, as the contract matches.
 */
export function invoiceSpendRefusal(
  key: Pick<VarnirLedgerKey, 'policy'> | null,
  spend: {network: string; token: string; amountRaw: bigint; creator: string},
  allowUnscoped: boolean,
): {refusal: MarketSpendRefusal | null; coSign: boolean} {
  const no = (r: MarketSpendRefusal) => ({refusal: r, coSign: false});
  if (!key) {
    return no(refuse('POLICY_UNKNOWN', "This server's own key was not found among this identity's ledger authorities, so its spending policy is unknown. Nothing was signed."));
  }
  const policy = key.policy;
  if (!policy) {
    if (allowUnscoped) return {refusal: null, coSign: false};
    return no(refuse('POLICY_MISSING', 'This key no longer carries a spending policy on the ledger, and VARNIR_ALLOW_UNSCOPED_KEY is not set, so nothing would bound this payment. Nothing was signed.'));
  }
  const net = spend.network.toLowerCase();
  const tok = spend.token.toLowerCase();
  const asset = `${spend.network}:${spend.token}`;
  const ruleKey = Object.keys(policy.rules ?? {}).find(k => {
    const sep = k.indexOf(':');
    return k.slice(0, sep).toLowerCase() === net && k.slice(sep + 1).toLowerCase() === tok;
  });
  const rule = ruleKey ? policy.rules![ruleKey]! : null;

  if (policy.assetsAllowlisted && !rule) {
    return no(refuse('POLICY_ASSET_DENIED', `This key's spending policy allows only listed assets, and the invoice's asset ${asset} is not one of them. Nothing was signed.`));
  }
  if (Array.isArray(policy.recipients) && policy.recipients.length > 0
    && !policy.recipients.some(r => String(r).toLowerCase() === spend.creator.toLowerCase())) {
    return no(refuse('POLICY_RECIPIENT_DENIED', `This key's spending policy only allows listed recipients, and the invoice's merchant ${spend.creator} is not one of them. Nothing was signed.`));
  }
  if (rule?.perTxMax != null && spend.amountRaw > BigInt(rule.perTxMax)) {
    return no(refuse('POLICY_PER_TX_EXCEEDED', `The invoice amount, ${spend.amountRaw} raw units of ${asset}, is above this key's per-transaction limit of ${rule.perTxMax}. Nothing was signed.`));
  }
  if (rule?.periodCap != null && spend.amountRaw > BigInt(rule.periodCap)) {
    return no(refuse('POLICY_PERIOD_CAP_EXCEEDED', `The invoice amount, ${spend.amountRaw} raw units of ${asset}, is above this key's whole rolling-period cap of ${rule.periodCap}. Nothing was signed.`));
  }
  const coSignOver = rule?.coSignOver != null ? rule.coSignOver : policy.coSignOver;
  const coSign = coSignOver != null && BigInt(coSignOver) >= BigInt(0) && spend.amountRaw > BigInt(coSignOver);
  return {refusal: null, coSign};
}
