import {classifyKey} from '../src/guard.js';
import type {VarnirLedgerKey, SpendPolicy} from '@varnir/chain-client';

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}

const POLICY: SpendPolicy = {version: 1, coSignOver: '500000000', rules: {'TRX-NILE:#native': {perTxMax: '100000000'}}};

function key(over: Partial<VarnirLedgerKey>): VarnirLedgerKey {
  return {
    publicKey: 'PUBAGENT', type: 'falcon', stake: 0, label: null, umid: null,
    role: 'proposer', isOwner: false, scopes: [], policy: POLICY,
    // An authority with no `expire` NEVER expires - the engine's convention,
    // and the opposite of TransferProposal's. Not a placeholder: it is what
    // every key on the network carries today.
    expire: null, isExpired: false,
    ...over,
  };
}

const scoped = key({});
const owner = key({publicKey: 'PUBOWNER', role: 'owner', isOwner: true, stake: 100, policy: null});
const noPolicy = key({publicKey: 'PUBNOPOL', policy: null});
const readonly = key({publicKey: 'PUBREADONLY', role: 'readonly', stake: 9000, policy: null});
const offledger = key({publicKey: 'PUBOFFLEDGER', role: 'offledger', policy: null});
const verifier = key({publicKey: 'PUBVERIFIER', role: 'verifier', policy: POLICY});
const dual = key({publicKey: 'PUBDUAL', role: 'dual', stake: 50, policy: POLICY});

check('a scoped key with a policy permits writes',
  classifyKey([scoped], 'PUBAGENT', false).mode === 'writes');

check('a key absent from the identity refuses to boot',
  classifyKey([scoped], 'PUBMISSING', false).mode === 'refuse');
check('the refusal says the key is not on the identity',
  classifyKey([scoped], 'PUBMISSING', false).reason.toLowerCase().includes('not attached'));

check('the owner key degrades to read-only',
  classifyKey([owner], 'PUBOWNER', false).mode === 'read-only');
check('the owner reason names the owner key',
  classifyKey([owner], 'PUBOWNER', false).reason.toLowerCase().includes('owner'));

check('a key with no spend policy degrades to read-only',
  classifyKey([noPolicy], 'PUBNOPOL', false).mode === 'read-only');
check('the no-policy reason names the missing policy',
  classifyKey([noPolicy], 'PUBNOPOL', false).reason.toLowerCase().includes('policy'));

check('the override restores writes for an owner key',
  classifyKey([owner], 'PUBOWNER', true).mode === 'writes');
check('the override restores writes for a policy-less key',
  classifyKey([noPolicy], 'PUBNOPOL', true).mode === 'writes');
check('the override does NOT resurrect a key missing from the identity',
  classifyKey([scoped], 'PUBMISSING', true).mode === 'refuse');

// --- role-specific guards -------------------
check('a readonly key degrades to read-only',
  classifyKey([readonly], 'PUBREADONLY', false).mode === 'read-only');
check('the readonly reason does NOT advise adding a policy',
  !classifyKey([readonly], 'PUBREADONLY', false).reason.toLowerCase().includes('add a spend policy'));
check('the readonly reason does NOT mention the override',
  !classifyKey([readonly], 'PUBREADONLY', false).reason.toLowerCase().includes('allow_unscoped'));

check('an offledger key degrades to read-only',
  classifyKey([offledger], 'PUBOFFLEDGER', false).mode === 'read-only');
check('the offledger reason does NOT advise adding a policy',
  !classifyKey([offledger], 'PUBOFFLEDGER', false).reason.toLowerCase().includes('add a spend policy'));
check('the offledger reason does NOT mention the override',
  !classifyKey([offledger], 'PUBOFFLEDGER', false).reason.toLowerCase().includes('allow_unscoped'));

// I2: the contract rejects every transfer a verifier key raises
// ("A verifier key cannot raise transfers") regardless of any spend policy -
// classifying it as `writes` used to offer all six write tools and fail
// every one with an opaque CONTRACT_REJECTED, one role short of the
// readonly/offledger guidance below.
check('a verifier key degrades to read-only, even with a policy',
  classifyKey([verifier], 'PUBVERIFIER', false).mode === 'read-only');
check('the verifier reason names the verifier role',
  classifyKey([verifier], 'PUBVERIFIER', false).reason.toLowerCase().includes('verifier'));
check('the verifier reason does NOT advise adding a policy',
  !classifyKey([verifier], 'PUBVERIFIER', false).reason.toLowerCase().includes('add a spend policy'));

check('a dual key with a policy permits writes',
  classifyKey([dual], 'PUBDUAL', false).mode === 'writes');

// --- authority expiry (Activeledger 4.8.0+) -------------------
// The engine drops an expired authority BEFORE it checks any signature, so an
// expired key can sign nothing on this identity. Classifying it as anything but
// `refuse` means the server boots cheerfully, advertises its write tools, and
// fails at the first spend with an opaque ledger rejection.
const expired = key({publicKey: 'PUBEXPIRED', expire: '2026-01-01T00:00:00Z', isExpired: true});

check('an expired key refuses to boot, even carrying a valid spend policy',
  classifyKey([expired], 'PUBEXPIRED', false).mode === 'refuse');
check('the expiry refusal says the key expired',
  classifyKey([expired], 'PUBEXPIRED', false).reason.toLowerCase().includes('expired'));
check('the expiry refusal names the date, so it is actionable',
  classifyKey([expired], 'PUBEXPIRED', false).reason.includes('2026-01-01T00:00:00Z'));
// The override lets an operator accept a RISK they understand. It cannot make
// a key the ledger refuses work - same as a key missing from the identity.
check('the override does NOT resurrect an expired key',
  classifyKey([expired], 'PUBEXPIRED', true).mode === 'refuse');
// An expired OWNER key must not fall into the owner branch's read-only
// degradation and read as merely unscoped.
check('an expired owner key refuses rather than degrading to read-only',
  classifyKey([key({publicKey: 'PUBOLDOWNER', role: 'owner', isOwner: true, stake: 100, policy: null,
    expire: '2026-01-01T00:00:00Z', isExpired: true})], 'PUBOLDOWNER', false).mode === 'refuse');
// The fail-OPEN half, and it is mandatory: `expire` arrived in 4.8.0, so almost
// every key on the network carries none. Reading absence as expired would
// refuse every existing deployment on upgrade.
check('a key with no expire at all still boots - absent means never expires',
  classifyKey([scoped], 'PUBAGENT', false).mode === 'writes');
check('a key dated in the future still boots',
  classifyKey([key({publicKey: 'PUBFUTURE', expire: '2030-01-01T00:00:00Z', isExpired: false})], 'PUBFUTURE', false).mode === 'writes');

// --- the key-matching trap (see this task's preamble) -------------------
// secp256k1 keys are hex: case-insensitive, 0x-prefix-tolerant.
check('a hex public key matches case-insensitively',
  classifyKey([key({publicKey: 'ABCDEF'})], 'abcdef', false).mode === 'writes');
check('a hex public key matches across an 0x prefix',
  classifyKey([key({publicKey: '0xABCDEF'})], 'abcdef', false).mode === 'writes');

// PQ keys are base64, which is CASE-SENSITIVE. Lowercasing would corrupt them.
const B64 = 'AbCdEf+/9w==';
check('a base64 public key matches exactly',
  classifyKey([key({publicKey: B64})], B64, false).mode === 'writes');
check('a base64 public key does NOT match case-folded',
  classifyKey([key({publicKey: B64})], B64.toLowerCase(), false).mode === 'refuse');

// The ledger stores the UNTAGGED on-wire key; a tagged value must not be passed in.
check('a tagged falcon key does not match the untagged ledger value',
  classifyKey([key({publicKey: B64})], `falcon-512:${B64}`, false).mode === 'refuse');

if (failed > 0) { console.error(`\n${failed} guard check(s) failed`); process.exit(1); }
console.log('\nAll guard checks passed');
