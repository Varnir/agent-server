import {LedgerRejection, VarnirError} from '@varnir/chain-client';
import {redact} from './log.js';

/**
 * A failure shaped so an assistant can EXPLAIN it rather than blindly retry.
 * `policy: true` means the ledger refused on the key's spending policy - the
 * feature working as designed, and something the user should hear in those
 * terms ("your agent key's per-transaction limit blocked this"), not as an
 * error.
 */
export interface ToolFailure {
  code: string;
  message: string;
  retryable: boolean;
  policy: boolean;
  /** Set only for REPEAT_PAYMENT: the earlier payment this one is identical to. */
  prior?: {umid: string; at: string};
  /**
   * Set only for PLAN_LIMIT: which of the account's plan caps refused the
   * create (e.g. openOrders), the plan, and the count against the cap. The
   * message says it plainly; `stale` means the plan couldn't be read, so a
   * retry shortly may succeed.
   */
  planLimit?: {limit: string; planId: string; count: number; cap: number; stale?: true};
  /**
   * Set only for OUTCOME_UNKNOWN: the transaction that COMMITTED but whose
   * result was not yet readable. Not a failure to send - confirm what it did
   * before any retry, or the payment can go out twice.
   */
  committedUmid?: string;
}

const POLICY_CODES = new Set([
  'POLICY_PER_TX_EXCEEDED',
  'POLICY_ASSET_DENIED',
  'POLICY_RECIPIENT_DENIED',
  'POLICY_PERIOD_CAP_EXCEEDED',
  'POLICY_COSIGN_REQUIRED',
  'SCOPE_DENIED',
]);

// I5: route every message through redact() here, at the single point every
// HTTP body and MCP tool result flows through, so the redaction contract
// holds by construction rather than by the current accident that no SDK
// error happens to interpolate the signing key.
export function toToolFailure(e: unknown): ToolFailure {
  // A ledger refusal that came AFTER an earlier node failed in transport may be that node's commit being refused as a
  // duplicate (send-to-any-node.ts). send() turns this into OUTCOME_UNKNOWN itself; the markets writes and the
  // exchange cancel/fill hand it through, so it is reported the same way here rather than as a clean refusal.
  // A POLICY_* refusal is the policy refusing this transaction, not a duplicate of an earlier commit: kept as it is.
  if (e instanceof LedgerRejection && e.afterTransportFailure && !POLICY_CODES.has(e.code)) {
    return {
      code: 'OUTCOME_UNKNOWN',
      message: redact(
        `The ledger refused this after an earlier node stopped answering, so the earlier attempt may have committed. ` +
          `Check the result (balances, positions or order status) before retrying - do NOT resend. ${e.message}`,
      ),
      retryable: false,
      policy: false,
    };
  }
  if (e instanceof VarnirError) {
    if (e.code === 'OUTCOME_UNKNOWN') {
      const umid = e.committedUmid ?? 'unknown';
      return {
        code: e.code,
        message: redact(
          `Committed (umid ${umid}), but the result is not visible yet: it may have moved money or be held ` +
            `for co-sign. Confirm before retrying - do NOT resend. ${e.message}`,
        ),
        retryable: false,
        policy: false,
        ...(e.committedUmid ? {committedUmid: e.committedUmid} : {}),
      };
    }
    return {
      code: e.code, message: redact(e.message), retryable: e.retryable, policy: POLICY_CODES.has(e.code),
      ...(e.priorUmid && e.priorAt ? {prior: {umid: e.priorUmid, at: e.priorAt}} : {}),
      ...(e.planLimit
        ? {
            planLimit: {
              limit: e.planLimit.limit,
              planId: e.planLimit.planId,
              count: e.planLimit.count,
              cap: e.planLimit.cap,
              ...(e.planLimit.stale ? {stale: true as const} : {}),
            },
          }
        : {}),
    };
  }
  if (e instanceof Error) {
    return {code: 'UNKNOWN', message: redact(e.message), retryable: false, policy: false};
  }
  return {code: 'UNKNOWN', message: redact(String(e)), retryable: false, policy: false};
}

/**
 * Classifies a body-parsing error (from `express.json({limit})`) into a
 * status/message pair that's safe to send over the wire. `express.json`
 * raises more than plain JSON syntax errors: `entity.too.large` (413) when
 * the body exceeds `limit`, and `charset.unsupported`/`encoding.unsupported`
 * (415) for a Content-Type/Content-Encoding it won't parse. Collapsing all
 * of those to a flat 400 hides the real problem from an otherwise
 * well-behaved caller. The message is always static - it must never echo
 * `err.message`, which can carry request bytes.
 */
export function classifyBodyError(err: unknown): {status: number; code: string; message: string} {
  const e = err as {type?: unknown; status?: unknown; statusCode?: unknown} | null | undefined;
  if (e?.type === 'entity.too.large') {
    return {status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds the 1MB limit.'};
  }
  if (e?.type === 'charset.unsupported' || e?.type === 'encoding.unsupported') {
    return {status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Unsupported request charset or content-encoding.'};
  }
  // Anything else from the body parser (bad JSON syntax, etc.) - preserve a
  // genuine 4xx status if the error carries one, clamped so an unrelated
  // thrown value can never turn into an unexpected 5xx here. The message
  // stays static either way.
  const rawStatus = typeof e?.status === 'number' ? e.status : typeof e?.statusCode === 'number' ? e.statusCode : 400;
  const status = rawStatus >= 400 && rawStatus < 500 ? rawStatus : 400;
  return {status, code: 'VALIDATION', message: 'Malformed JSON body.'};
}

export function httpStatusFor(code: string): number {
  if (POLICY_CODES.has(code)) return 403;
  switch (code) {
    case 'VALIDATION': return 400;
    case 'NOT_FOUND': return 404;
    case 'NOT_OWNER': return 403;
    case 'PLAN_LIMIT': return 403;
    case 'INSUFFICIENT_BALANCE': return 409;
    case 'ALREADY_SETTLED': return 409;
    case 'EXPIRED': return 409;
    case 'TREASURY_GATED': return 409;
    case 'REPEAT_PAYMENT': return 409;
    // Not 404: the transaction committed. 409 = "the state is not what a
    // blind retry assumes"; the body carries committedUmid to confirm with.
    case 'OUTCOME_UNKNOWN': return 409;
    case 'CONTRACT_REJECTED': return 422;
    case 'NODE_UNREACHABLE': return 503;
    default: return 500;
  }
}
