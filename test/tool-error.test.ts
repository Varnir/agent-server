import {toToolFailure, httpStatusFor} from '../src/tool-error.js';
import {VarnirError, LedgerRejection} from '@varnir/chain-client';

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}

const perTx = toToolFailure(new VarnirError('POLICY_PER_TX_EXCEEDED', 'over the per-tx ceiling'));
check('a policy rejection keeps its code', perTx.code === 'POLICY_PER_TX_EXCEEDED');
check('a policy rejection keeps its message', perTx.message === 'over the per-tx ceiling');
check('a policy rejection is flagged as a policy failure', perTx.policy === true);
check('a policy rejection is not blindly retryable', perTx.retryable === false);

const unreachable = toToolFailure(new VarnirError('NODE_UNREACHABLE', 'no node answered'));
check('NODE_UNREACHABLE is retryable', unreachable.retryable === true);
check('NODE_UNREACHABLE is not a policy failure', unreachable.policy === false);
const unreachableWrite = toToolFailure(new VarnirError('NODE_UNREACHABLE', 'no node answered'), true);
check('NODE_UNREACHABLE on a write is OUTCOME_UNKNOWN, not retryable, and says to check first',
  unreachableWrite.code === 'OUTCOME_UNKNOWN' && unreachableWrite.retryable === false && /before trying again/.test(unreachableWrite.message) && unreachableWrite.committedUmid === undefined,
  JSON.stringify(unreachableWrite));
check('a refusal on a write is unchanged', toToolFailure(new VarnirError('POLICY_PER_TX_EXCEEDED', 'x'), true).code === 'POLICY_PER_TX_EXCEEDED');

for (const [code, text] of [
  ['NODE_UNREACHABLE', "Wallet w-1 was assigned on-chain but has not reached Varnir's wallet index after 30000ms. It is yours: use it, do not claim another."],
  ['OUTCOME_UNKNOWN', 'The wallet this call claimed (w-1) is not yet visible as yours.'],
] as const) {
  const f = toToolFailure(Object.assign(new VarnirError(code, text, {retryable: false}), {walletId: 'w-1'}), true);
  check(`${code} after a wallet was claimed is OUTCOME_UNKNOWN with the wallet message only`,
    f.code === 'OUTCOME_UNKNOWN' && f.retryable === false && f.walletId === 'w-1' && f.message === text, JSON.stringify(f));
}
const lostInvoice = toToolFailure(Object.assign(new VarnirError('NODE_UNREACHABLE', 'The scanner did not answer.', {retryable: false}), {walletId: 'w-1'}), true);
check('a message that does not name the claimed wallet gets it in front',
  lostInvoice.message === 'Wallet w-1 was assigned to this account: use it, do not claim another. The scanner did not answer.', lostInvoice.message);
const cappedAfterClaim = toToolFailure(Object.assign(new VarnirError('PLAN_LIMIT', 'Plan cap.'), {walletId: 'w-1'}), true);
check('a definite refusal after a claim keeps its code and names the wallet',
  cappedAfterClaim.code === 'PLAN_LIMIT' && cappedAfterClaim.walletId === 'w-1' && /w-1/.test(cappedAfterClaim.message), JSON.stringify(cappedAfterClaim));

for (const c of ['POLICY_ASSET_DENIED', 'POLICY_RECIPIENT_DENIED', 'POLICY_PERIOD_CAP_EXCEEDED', 'POLICY_COSIGN_REQUIRED', 'SCOPE_DENIED'] as const) {
  check(`${c} is flagged as a policy failure`, toToolFailure(new VarnirError(c, 'x')).policy === true);
}

const plain = toToolFailure(new Error('something broke'));
check('a plain Error becomes UNKNOWN', plain.code === 'UNKNOWN');
check('a plain Error keeps its message', plain.message === 'something broke');

const weird = toToolFailure('a string throw');
check('a non-Error throw still produces a failure', weird.code === 'UNKNOWN' && weird.message.length > 0);

check('policy rejections map to 403', httpStatusFor('POLICY_PER_TX_EXCEEDED') === 403);
check('SCOPE_DENIED maps to 403', httpStatusFor('SCOPE_DENIED') === 403);
check('VALIDATION maps to 400', httpStatusFor('VALIDATION') === 400);
check('NOT_FOUND maps to 404', httpStatusFor('NOT_FOUND') === 404);
check('NODE_UNREACHABLE maps to 503', httpStatusFor('NODE_UNREACHABLE') === 503);
check('an unknown code maps to 500', httpStatusFor('UNKNOWN') === 500);

const planRefusal = {code: 'plan_limit' as const, limit: 'openOrders' as const, planId: 'free' as const, planName: 'Free', count: 3, cap: 3, error: 'The Free plan allows 3 open orders on the book, and this account has 3.'};
const planLimited = toToolFailure(new VarnirError('PLAN_LIMIT', planRefusal.error, {planLimit: planRefusal}));
check('PLAN_LIMIT keeps its code and plain message', planLimited.code === 'PLAN_LIMIT' && planLimited.message === planRefusal.error);
check('PLAN_LIMIT carries the cap facts', planLimited.planLimit?.limit === 'openOrders' && planLimited.planLimit.cap === 3 && planLimited.planLimit.count === 3);
check('PLAN_LIMIT is not a spending-policy failure, and not blindly retryable', planLimited.policy === false && planLimited.retryable === false);
check('PLAN_LIMIT maps to 403', httpStatusFor('PLAN_LIMIT') === 403);

const repeat = toToolFailure(new LedgerRejection(
  `Repeat payment: identical to ${'f'.repeat(64)} at 2026-09-25T10:00:00.000Z. Send again with repeat:true if intended.`));
check('REPEAT_PAYMENT surfaces its code', repeat.code === 'REPEAT_PAYMENT');
check('and the prior payment', repeat.prior?.umid === 'f'.repeat(64) && repeat.prior?.at === '2026-09-25T10:00:00.000Z');
check('is not a policy refusal', repeat.policy === false);
check('maps to 409', httpStatusFor('REPEAT_PAYMENT') === 409);

const unknownOutcome = toToolFailure(new VarnirError(
  'OUTCOME_UNKNOWN', `Transaction u-1 COMMITTED, but the stream it created (s) could not be read back.`, {committedUmid: 'u-1'}));
check('OUTCOME_UNKNOWN keeps its code', unknownOutcome.code === 'OUTCOME_UNKNOWN');
check('OUTCOME_UNKNOWN carries the committed umid', unknownOutcome.committedUmid === 'u-1');
check('OUTCOME_UNKNOWN is not retryable', unknownOutcome.retryable === false);
check('OUTCOME_UNKNOWN tells the assistant it committed and to confirm first',
  /Committed \(umid u-1\)/.test(unknownOutcome.message) && /Confirm before retrying - do NOT resend/.test(unknownOutcome.message),
  unknownOutcome.message);
check('OUTCOME_UNKNOWN is NOT a 404', httpStatusFor('OUTCOME_UNKNOWN') === 409);

if (failed > 0) { console.error(`\n${failed} tool-error check(s) failed`); process.exit(1); }
console.log('\nAll tool-error checks passed');
