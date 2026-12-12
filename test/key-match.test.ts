import {samePublicKey} from '../src/key-match.js';

let failed = 0;
function check(b: string, ok: boolean) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}`); }
}

check('identical hex matches', samePublicKey('abcdef', 'abcdef'));
check('hex matches across case', samePublicKey('ABCDEF', 'abcdef'));
check('hex matches across an 0x prefix', samePublicKey('0xABCDEF', 'abcdef'));
check('different hex does not match', samePublicKey('abcdef', 'abc123') === false);

const B64 = 'AbCdEf+/9w==';
check('identical base64 matches', samePublicKey(B64, B64));
check('base64 does NOT match case-folded', samePublicKey(B64, B64.toLowerCase()) === false);

const B64_WITH_0X = '0xAbCdEf+/9w==';
check('base64 starting with 0x matches exactly', samePublicKey(B64_WITH_0X, B64_WITH_0X));
check('base64 starting with 0x does NOT match case-folded', samePublicKey(B64_WITH_0X, '0xabcdef+/9w==') === false);

check('empty strings never match', samePublicKey('', '') === false);

if (failed > 0) { console.error(`\n${failed} key-match check(s) failed`); process.exit(1); }
console.log('\nAll key-match checks passed');
