import {buildTools} from '../src/tools.js';
import type {VarnirClient} from '@varnir/chain-client';

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}

const POLICY = {version: 1 as const, coSignOver: '500000000'};
const fake = {
  getIdentityStream: async () => ({name: 'test-identity'}),
  getBalances: async () => [{network: 'TRX-NILE', symbol: 'TRX', amount: '12.5'}],
  listTokens: async () => [{network: 'TRX-NILE', address: '0xabc', symbol: 'USDT', decimals: 6}],
  getOrderBook: async () => [{orderHash: 'HASH1', receivedAt: 1, order: {maker: 'me'}}],
  listTransactions: async () => [{umid: 'UMID1'}],
  getTransfer: async () => null,
  listLedgerKeys: async () => [
    {publicKey: 'PUBAGENT', policy: POLICY, scopes: ['x'], role: 'proposer', isOwner: false, type: 'falcon', stake: 0, label: null, umid: null},
    {publicKey: 'PUBOTHER', policy: null, scopes: [], role: 'owner', isOwner: true, type: 'secp256k1', stake: 100, label: null, umid: null},
  ],
} as unknown as VarnirClient;

const ctx = {client: fake, identity: 'identity-abc', network: 'TRX-NILE', publicKeyHex: 'PUBAGENT', mode: 'writes' as const, reason: 'Scoped agent key with an on-ledger spend policy.'};
const tools = buildTools(ctx);
const byName = new Map(tools.map(t => [t.name, t]));

const EXPECTED_READS = ['get_identity', 'get_balances', 'list_tokens', 'get_order_book', 'list_transactions', 'get_transfer', 'get_spend_policy', 'get_invoice',
  'markets_list', 'market_get', 'market_book', 'market_positions', 'market_eligibility', 'market_my_orders', 'order_status', 'market_order_preview'];
for (const n of EXPECTED_READS) {
  check(`${n} exists`, byName.has(n));
  check(`${n} is marked read`, byName.get(n)?.write === false);
}

const EXPECTED_WRITES = ['create_order', 'fill_order', 'market_order', 'cancel_order', 'send', 'transfer_on_ledger', 'create_invoice',
  'market_order_place', 'market_order_cancel', 'market_mint', 'market_merge', 'market_redeem'];
for (const n of EXPECTED_WRITES) {
  check(`${n} exists`, byName.has(n));
  check(`${n} is marked write`, byName.get(n)?.write === true);
}
// 15 core + 8 market reads + 5 market writes; the 4 opt-in market tools are absent by default (markets-tools.test.ts).
check('exactly twenty-eight tools ship by default', tools.length === 28, String(tools.length));

// The denylist: an assistant must never be able to widen its own authority.
for (const banned of ['add_key', 'remove_key', 'addKey', 'removeKey', 'set_approval_threshold']) {
  check(`${banned} is NOT exposed`, !byName.has(banned));
}

check('every tool has a non-trivial description', tools.every(t => t.description.length > 30));

// The denylist, camelCase form - every key-management method, not just the two
// the snake_case pass happens to share a spelling with.
for (const banned of ['addKey', 'removeKey', 'setApprovalThreshold']) {
  check(`${banned} (camelCase) is NOT exposed`, !byName.has(banned));
}

// Descriptions that make a safety claim must make the RIGHT one.
check('get_balances does not call the raw total "spendable"', !byName.get('get_balances')!.description.toLowerCase().includes('spendable'));
check('get_balances points at reserved/available, not just the raw total', byName.get('get_balances')!.description.toLowerCase().includes('reserved'));
check('list_transactions does not promise an ordering the SDK does not guarantee', !byName.get('list_transactions')!.description.toLowerCase().includes('most recent first'));
check('list_transactions mentions the unindexed case', byName.get('list_transactions')!.description.toLowerCase().includes('indexed'));
check('market_order description says a PARTIAL fill is normal', byName.get('market_order')!.description.toLowerCase().includes('part') && byName.get('market_order')!.description.toLowerCase().includes('normal'));
// The description must NOT claim a zero fill is a normal non-error outcome:
// VarnirClient.marketOrder has no return path producing an empty `fills` -
// every zero-fill case throws (orders.test.ts pins all four), so a real
// zero fill reaches the assistant as an error. Overclaiming otherwise here
// is the same mistake as C1, pointed the other way.
check('market_order description does NOT claim a full zero fill is a normal non-error outcome',
  !byName.get('market_order')!.description.toLowerCase().includes('or none of it, is a normal'));
check('market_order description says nothing-filled comes back as an error to read, not a no-op',
  byName.get('market_order')!.description.toLowerCase().includes('nothing') && byName.get('market_order')!.description.toLowerCase().includes('error'));
check('transfer_on_ledger no longer claims status distinguishes a hold on its own', byName.get('transfer_on_ledger')!.description.toLowerCase().includes('awaiting') || byName.get('transfer_on_ledger')!.description.toLowerCase().includes('without moving money'));

// get_transfer must not overclaim: a bare umid cannot reliably distinguish
// "still settling" from "held for a co-sign that will never resolve on its
// own" - the description must say so honestly rather than guess.
check('get_transfer admits it cannot distinguish a co-sign hold from still-settling', byName.get('get_transfer')!.description.toLowerCase().includes('cannot tell'));
check('get_transfer does not claim null means the transfer failed', byName.get('get_transfer')!.description.toLowerCase().includes('does not mean anything failed'));

// get_spend_policy must return THIS key's policy, not the whole keychain.
const policyOut = await byName.get('get_spend_policy')!.handler({}) as Record<string, unknown>;
check('get_spend_policy returns this key policy', JSON.stringify(policyOut.policy) === JSON.stringify(POLICY));
check('get_spend_policy does not leak other keys', !JSON.stringify(policyOut).includes('PUBOTHER'));
check('get_spend_policy reports the write mode', policyOut.mode === 'writes');
check('get_spend_policy reports keyFound true when the key IS on the ledger', policyOut.keyFound === true);

// get_spend_policy when THIS key is not on the ledger at all: must not read as "no limits".
const noKeyFake = {
  ...fake,
  listLedgerKeys: async () => [
    {publicKey: 'PUBOTHER', policy: null, scopes: [], role: 'owner', isOwner: true, type: 'secp256k1', stake: 100, label: null, umid: null},
  ],
} as unknown as VarnirClient;
const noKeyOut = await buildTools({...ctx, client: noKeyFake}).find(t => t.name === 'get_spend_policy')!.handler({}) as Record<string, unknown>;
check('get_spend_policy reports keyFound false when this key is absent', noKeyOut.keyFound === false);
check('get_spend_policy does NOT report policy: null the same way as "no limits" - still null but flagged', noKeyOut.policy === null && noKeyOut.keyFound === false);

const balances = await byName.get('get_balances')!.handler({}) as unknown[];
check('get_balances passes the SDK result through', Array.isArray(balances) && balances.length === 1);

// --- T6: handler-level tests for every read tool, not just get_balances/get_spend_policy ---
const identityOut = await byName.get('get_identity')!.handler({}) as Record<string, unknown>;
check('get_identity passes the SDK result through', identityOut.name === 'test-identity');

const tokensOut = await byName.get('list_tokens')!.handler({}) as unknown[];
check('list_tokens passes the SDK result through', Array.isArray(tokensOut) && tokensOut.length === 1);

const bookOut = await byName.get('get_order_book')!.handler({}) as unknown[];
check('get_order_book passes the SDK result through', Array.isArray(bookOut) && bookOut.length === 1);

// list_transactions: the indexed (normal array) case.
const txOut = await byName.get('list_transactions')!.handler({}) as Record<string, unknown>;
check('list_transactions reports indexed:true for a real array', txOut.indexed === true);
check('list_transactions carries the transactions through', Array.isArray(txOut.transactions) && (txOut.transactions as unknown[]).length === 1);

// list_transactions: the UnindexedFallback case ({unknown: 1}, not an array) must NOT be
// treated as a transaction list.
const unindexedFake = {...fake, listTransactions: async () => ({unknown: 1})} as unknown as VarnirClient;
const unindexedOut = await buildTools({...ctx, client: unindexedFake}).find(t => t.name === 'list_transactions')!.handler({}) as Record<string, unknown>;
check('list_transactions reports indexed:false for the unindexed fallback shape', unindexedOut.indexed === false);
check('list_transactions returns an empty list, not the raw {unknown:1} shape, when unindexed', Array.isArray(unindexedOut.transactions) && (unindexedOut.transactions as unknown[]).length === 0);

// --- get_transfer: the three outcomes it must tell apart ---

// Not yet settled: the SDK's getTransfer legitimately returns null both for
// an unknown umid and for one still moving through the presign queue.
const notSettledOut = await byName.get('get_transfer')!.handler({umid: 'UMID-PENDING'}) as Record<string, unknown>;
check('get_transfer reports not_settled when the SDK returns null', notSettledOut.status === 'not_settled');
check('get_transfer does not call a null receipt an error', notSettledOut.status !== 'error');

// Settled: a real receipt, success true/absent, carrying the L1 txid and gas fee.
const settledFake = {
  ...fake,
  getTransfer: async () => ({
    receipt: {txid: '99efb5a6deadbeef'},
    time: 1758000000000,
    confirmed: {success: true, umid: 'UMID-OK', date: 1758000000000, gasFee: '1100000'},
  }),
} as unknown as VarnirClient;
const settledOut = await buildTools({...ctx, client: settledFake}).find(t => t.name === 'get_transfer')!.handler({umid: 'UMID-OK'}) as Record<string, unknown>;
check('get_transfer reports status settled for a real receipt', settledOut.status === 'settled');
check('get_transfer surfaces the L1 txid', settledOut.txid === '99efb5a6deadbeef');
check('get_transfer surfaces the gas fee', settledOut.gasFee === '1100000');

// Failed: Varnir.ConfirmWithdraw writes a terminal outcome even for a
// refunded withdrawal - `success: false` is a receipt too, not an absence of one.
const failedFake = {
  ...fake,
  getTransfer: async () => ({
    receipt: {txid: 'somehash'},
    time: 1758000000000,
    success: false,
    confirmed: {success: false, umid: 'UMID-FAILED', date: 1758000000000, gasFee: '900000'},
  }),
} as unknown as VarnirClient;
const failedOut = await buildTools({...ctx, client: failedFake}).find(t => t.name === 'get_transfer')!.handler({umid: 'UMID-FAILED'}) as Record<string, unknown>;
check('get_transfer reports status failed for a success:false receipt', failedOut.status === 'failed');
check('get_transfer does NOT report a failed/refunded withdrawal as settled', failedOut.status !== 'settled');

if (failed > 0) { console.error(`\n${failed} read-tool check(s) failed`); process.exit(1); }
console.log('\nAll read-tool checks passed');
