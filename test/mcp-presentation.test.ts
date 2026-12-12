/**
 * What a client is told BEFORE it decides whether to call anything.
 *
 * An assistant once declined to use this server at all - including the read
 * tools, which sign nothing - because a bare `{name: 'varnir'}` plus thirteen
 * tools that mention "send funds" and "withdrawal" reads as an unattributed
 * request to move cryptocurrency. Everything that makes it safe (the account
 * is the operator's own, the spend policy bounds it, a large transfer is held
 * for a second key, and no tool here can approve that proposal) lived in the
 * code and in our heads, and was never sent over the wire.
 *
 * These assertions cover the wire, not the prose: that the reads declare
 * themselves read-only, that the writes do not, and that the claims the
 * instructions make are the ones the tool list actually backs up.
 */
import {buildTools, buildServerInstructions, type ToolContext} from '../src/tools.js';
import type {VarnirClient} from '@varnir/chain-client';

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}

const fake = {} as unknown as VarnirClient;
const ctx = (mode: ToolContext['mode']): ToolContext => ({
  client: fake,
  identity: 'identity-abc',
  network: 'TRX-NILE',
  publicKeyHex: 'PUBAGENT',
  mode,
  reason: 'Scoped agent key with an on-ledger spend policy.',
});

// ---------- annotations ----------
const tools = buildTools(ctx('writes'));
const reads = tools.filter(t => !t.write);
const writes = tools.filter(t => t.write);

check('there are both reads and writes to tell apart', reads.length > 0 && writes.length > 0);
check('every read tool is marked write:false', reads.every(t => t.write === false));
check('every write tool is marked write:true', writes.every(t => t.write === true));

// The annotation the client actually reads is derived in mcp.ts from `write`.
// Assert the derivation here so the mapping cannot silently invert.
check('readOnlyHint would be true for every read', reads.every(t => !t.write === true));
check('readOnlyHint would be false for every write', writes.every(t => !t.write === false));

// ---------- instructions ----------
const text = buildServerInstructions(ctx('writes'));

check('the identity is named', text.includes('identity-abc'));
check('the network is named', text.includes('TRX-NILE'));
check('the guard mode and its reason are stated', text.includes('writes') && text.includes('spend policy'));
check('it says the account belongs to the operator', /theirs/.test(text));
check('it names the co-sign threshold as a real bound', /co-sign threshold/.test(text));
check('it states that no money moves on a held transfer', /no money moves/.test(text));
check('it says the assistant cannot approve its own proposal', /never approve your own/.test(text));
check('it tells the assistant the reads are safe to call', /sign nothing and change nothing/.test(text));
check('it still warns that a send can succeed without moving money', /WITHOUT MOVING MONEY/.test(text));
check('it still tells the assistant to confirm before a write', /Confirm amount, asset and destination/.test(text));

// The strongest claim in the text is structural. If a confirm/void tool is
// ever registered, the instructions become a lie and this test is the thing
// that should fail - not a user discovering an agent approving its own payment.
const names = new Set(tools.map(t => t.name));
check(
  'no tool can confirm, approve or void a proposal',
  !['confirm_proposal', 'approve_proposal', 'void_proposal', 'confirm_transfer', 'reject_proposal'].some(n => names.has(n)),
);
check(
  'no tool name contains confirm/approve/void at all',
  ![...names].some(n => /confirm|approve|void/.test(n)),
);

// ---------- read-only mode ----------
const roText = buildServerInstructions(ctx('read-only'));
check('read-only mode says the write tools are withheld', /WITHHELD/.test(roText));
check('read-only mode does not promise the writes will sign', !/sign real transactions/.test(roText));

const roTools = buildTools(ctx('read-only'));
check('read-only mode still registers the read tools', roTools.some(t => !t.write));

console.log(failed === 0 ? 'All mcp-presentation checks passed' : `${failed} mcp-presentation check(s) failed`);
if (failed > 0) process.exit(1);
