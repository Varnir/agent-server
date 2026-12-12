/**
 * Compare two public keys as the ledger stores them.
 *
 * This is fiddly for one reason: Varnir carries two key types with two
 * encodings. A secp256k1 public key is hex - case-insensitive, sometimes
 * 0x-prefixed. A post-quantum (Falcon) public key is base64, which is
 * CASE-SENSITIVE and whose alphabet includes '+', '/' and '='. Case-folding a
 * base64 key to "normalise" it corrupts it, and Falcon is the default key type
 * for new keys, so a naive comparison fails on exactly the keys this server is
 * meant to run behind.
 *
 * So: compare exactly first, which is always correct; only fall back to a
 * case-insensitive compare when BOTH sides are unambiguously hex.
 */
const HEX = /^[0-9a-fA-F]+$/;

function stripPrefix(s: string): string {
  const t = s.trim();
  return t.startsWith('0x') || t.startsWith('0X') ? t.slice(2) : t;
}

export function samePublicKey(a: string, b: string): boolean {
  const x = a.trim();
  const y = b.trim();
  if (!x || !y) return false;
  if (x === y) return true;
  const hx = stripPrefix(x);
  const hy = stripPrefix(y);
  if (!HEX.test(hx) || !HEX.test(hy)) return false;
  return hx.toLowerCase() === hy.toLowerCase();
}
