/**
 * The `send` tool's provider (tenancy) fee: W2 shard naming through chain-client send(), the server's own quote passed
 * as the withdrawal-only bound `maxWithdrawalTenantFee` (signed on the L1 path only, ignored on every ledger route), and
 * the operator's INTERIM rule VARNIR_MAX_PROVIDER_FEE_BPS (provider-fee-cap.ts: only 300, the default). Governing rule:
 * no behaviour change for members while tag-free fees are off; an AI never chooses its own cap.
 *
 * Expected values are worked out here independently (node:crypto, plain arithmetic), not with the functions under test:
 * the shard is sha256(tenantId + 'tenant.shard.' + index), the index the priority map's entry, else the first 8 hex of
 * sha256(sender id) mod the shard count; the fee is rates.withdrawal (bps of the amount, plus flat).
 */
import {createHash} from 'node:crypto';
import {buildTools, buildServerInstructions, WITHDRAWAL_FEE_ABOVE_LIMIT} from '../src/tools.js';
import {loadConfig, ConfigError} from '../src/config.js';
import {REST_METHODS} from '../src/rest-methods.js';
import {VarnirClient, VARNIR_NETWORKS, clearTagFreeSwitchCache} from '@varnir/chain-client';

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}

const h = (v: string) => createHash('sha256').update(v).digest('hex');
const toolNamed = (name: string) => (client: unknown, over: Record<string, unknown> = {}) =>
  new Map(buildTools({client, identity: 'identity-abc', network: 'testnet', publicKeyHex: 'PUB', mode: 'writes', reason: 'n/a', ...over} as never).map(t => [t.name, t])).get(name)!;
const toolFor = toolNamed('send');
const transferTool = toolNamed('transfer_on_ledger');

// ---------- 1. A fake client: what the tool passes and reports ----------
const QUOTE = {tenantId: 'a'.repeat(64), shardId: 'SHARD-1', transfer: {fee: '105'}, withdrawal: {fee: '207'}};
const TENANT_207 = {shardId: 'SHARD-1', quote: {fee: '207', total: '1000207'}};
function fake(opts: {quote?: unknown; quoteThrows?: Error; tenant?: unknown; settledOn?: string; proposal?: unknown; token?: unknown; tokenThrows?: boolean; tagFree?: boolean | 'throws'} = {}) {
  const calls: Array<{method: string; args: any[]}> = [];
  const client = {
    // Only when a test sets `tagFree`: the other fakes have no switch read at all (an old client reads as OFF).
    ...(opts.tagFree !== undefined ? {
      readTagFreeFeesOn: async () => {
        calls.push({method: 'readTagFreeFeesOn', args: []});
        if (opts.tagFree === 'throws') throw new Error('nodes down');
        return opts.tagFree;
      },
    } : {}),
    transferOnLedger: async (...args: any[]) => {
      calls.push({method: 'transferOnLedger', args});
      const tenant = 'tenant' in opts ? opts.tenant : null;
      return {umid: 'UMID-L2', ...(tenant ? {tenant} : {}), ...(opts.proposal ? {proposal: opts.proposal} : {})};
    },
    getToken: async (...args: any[]) => {
      calls.push({method: 'getToken', args});
      if (opts.tokenThrows) throw new Error('gateway blip');
      return 'token' in opts ? opts.token : {decimals: 6};
    },
    quoteTenantFee: async (...args: any[]) => {
      calls.push({method: 'quoteTenantFee', args});
      if (opts.quoteThrows) throw opts.quoteThrows;
      return 'quote' in opts ? opts.quote : QUOTE;
    },
    send: async (...args: any[]) => {
      calls.push({method: 'send', args});
      const tenant = 'tenant' in opts ? opts.tenant : TENANT_207;
      return {umid: 'UMID-1', settledOn: opts.settledOn ?? 'l1', ...(tenant ? {tenant} : {}), ...(opts.proposal ? {proposal: opts.proposal} : {})};
    },
  };
  return {client, calls, sends: () => calls.filter(c => c.method === 'send').map(c => c.args[0]), called: (m: string) => calls.some(c => c.method === m)};
}
const SEND = {chain: 'niles', to: 'TRECIPIENT', amount: '1'}; // TRX: 6 decimals, so 1000000 smallest units
const PLAIN = {chain: 'niles', to: 'TRECIPIENT', amount: '1'}; // exactly what send() got before this change

{
  // Default: 207 <= 3% of 1000000 (30000): the quote is passed as the withdrawal-only bound.
  const f = fake();
  const out = await toolFor(f.client).handler({...SEND, maxTenantFee: '999999', maxWithdrawalTenantFee: '999999', settlement: 'ledger'}) as any;
  check('a member is sent', out.status === 'sent' && out.umid === 'UMID-1', JSON.stringify(out));
  check('the quote is read with the raw amount (1 TRX = 1000000)', JSON.stringify(f.calls.find(c => c.method === 'quoteTenantFee')!.args) === JSON.stringify([{amountRaw: '1000000'}]));
  const s = f.sends()[0];
  check("the server's quoted withdrawal fee is passed as maxWithdrawalTenantFee; no maxTenantFee, no settlement (the route is send()'s own)",
    JSON.stringify(s) === JSON.stringify({...PLAIN, maxWithdrawalTenantFee: '207'}), JSON.stringify(s));
  check('AI-posted maxTenantFee, maxWithdrawalTenantFee or settlement never reach the SDK', !('maxTenantFee' in s) && s.maxWithdrawalTenantFee === '207' && !('settlement' in s));
  check('no extra route lookup: only quoteTenantFee and send (native asset: no token read)', JSON.stringify(f.calls.map(c => c.method)) === JSON.stringify(['quoteTenantFee', 'send']));
  check('the result reports the provider fee: raw, human (207 / 10^6), decimals, shard and the bound signed',
    JSON.stringify(out.providerFee) === JSON.stringify({raw: '207', amount: '0.000207', decimals: 6, shardId: 'SHARD-1', signedCap: '207'}), JSON.stringify(out.providerFee));
}
{
  // A send that settled on the ledger: the bound was ignored there; a fee it carries is reported with signedCap null.
  const f = fake({settledOn: 'ledger', tenant: {shardId: 'SHARD-1', quote: {fee: '105', total: '1000105'}}});
  const out = await toolFor(f.client).handler(SEND) as any;
  check('ledger route: the transfer fee is reported with signedCap null (no bound on a ledger transfer)', out.providerFee?.raw === '105' && out.providerFee?.signedCap === null);
}
{
  // A quote above 3% of the amount (a flat fee on a small amount): NOT refused and NOT bound, so sent exactly as before.
  const flat = fake({quote: {...QUOTE, withdrawal: {fee: '30001'}}, tenant: null});
  const out = await toolFor(flat.client).handler(SEND) as any;
  check('a quote above 3% (30001 > 30000) is not refused', out.status === 'sent', JSON.stringify(out));
  check('a quote above 3% is sent with no bound, exactly as before', JSON.stringify(flat.sends()[0]) === JSON.stringify(PLAIN));
  // Exactly at 3%: bound.
  const edge = fake({quote: {...QUOTE, withdrawal: {fee: '30000'}}});
  await toolFor(edge.client).handler(SEND);
  check('a quote of exactly 3% (30000) is bound', edge.sends()[0].maxWithdrawalTenantFee === '30000');
  // A fee of 0 is bound as '0' (a rise before signing is refused, not charged).
  const zero = fake({quote: {...QUOTE, withdrawal: {fee: '0'}}});
  await toolFor(zero.client).handler(SEND);
  check("a quoted fee of 0 is bound as '0'", zero.sends()[0].maxWithdrawalTenantFee === '0');
}
{
  // Not a member: exactly as before, and no provider fee.
  const f = fake({quote: null, tenant: null});
  const out = await toolFor(f.client).handler(SEND) as any;
  check('a hub sender is sent with exactly the arguments it had before', out.status === 'sent' && JSON.stringify(f.sends()[0]) === JSON.stringify(PLAIN));
  check('a hub sender reports providerFee null', out.providerFee === null);
}
{
  // Switch OFF: chain-client sent the plain withdrawal (no tenant on the result): no fee was charged, none reported.
  const out = await toolFor(fake({tenant: null}).client).handler(SEND) as any;
  check('the plain fallback (tag-free switch off) reports providerFee null', out.status === 'sent' && out.providerFee === null);
}
{
  // Co-sign is unchanged: a held send is still awaiting_cosign, with the fee it carries.
  const out = await toolFor(fake({proposal: {id: 'PROP1'}}).client).handler(SEND) as any;
  check('a co-sign-held member send is still awaiting_cosign, NO MONEY HAS MOVED', out.status === 'awaiting_cosign' && /NO MONEY HAS MOVED/.test(out.message));
  check('and reports the provider fee it carries', out.providerFee?.raw === '207');
}
{
  // What the quote needs cannot be read: sent exactly as before; the SDK decides.
  const blip = fake({tokenThrows: true, tenant: null});
  const a = await toolFor(blip.client).handler({...SEND, token: '0xTOKEN'}) as any;
  check('a transient getToken failure is not turned into a refusal: sent as before', a.status === 'sent' && JSON.stringify(blip.sends()[0]) === JSON.stringify({...PLAIN, token: '0xTOKEN'}) && !blip.called('quoteTenantFee'));
  const unknownToken = fake({token: null, tenant: null});
  check('unknown token decimals: sent as before (the SDK refuses an unregistered token itself)', (await toolFor(unknownToken.client).handler({...SEND, token: '0xTOKEN'}) as any).status === 'sent' && !unknownToken.called('quoteTenantFee'));
  const badConfig = fake({quoteThrows: Object.assign(new Error("This identity's tenancy fee cannot be quoted"), {code: 'VALIDATION'}), tenant: null});
  const c = await toolFor(badConfig.client).handler(SEND) as any;
  check('a fee config that cannot be quoted: not refused, sent as before', c.status === 'sent' && JSON.stringify(badConfig.sends()[0]) === JSON.stringify(PLAIN));
  const badAmount = fake({tenant: null});
  await toolFor(badAmount.client).handler({...SEND, amount: '0.0000001'});
  check('an amount the quote cannot scale is left to the SDK, as before', JSON.stringify(badAmount.sends()[0]) === JSON.stringify({...PLAIN, amount: '0.0000001'}) && !badAmount.called('quoteTenantFee'));
}
{
  // The tool's own surface: no cap input, and it says what it returns.
  const tool = toolFor(fake().client);
  check('send has no maxTenantFee, maxWithdrawalTenantFee or settlement input', !('maxTenantFee' in tool.inputSchema) && !('maxWithdrawalTenantFee' in tool.inputSchema) && !('settlement' in tool.inputSchema));
  for (const phrase of ['PROVIDER FEE', 'may pay', 'once tag-free fees are switched on', 'providerFee', 'you cannot set or raise it', 'never charges more than 3%']) {
    check(`send's description says: ${phrase}`, tool.description.includes(phrase));
  }
  check("send's description no longer says a member 'also pays' or PRICE_TOO_HIGH", !/also pays/.test(tool.description) && !tool.description.includes('PRICE_TOO_HIGH'));
  const ins = buildServerInstructions({client: fake().client, identity: 'i', network: 'testnet', publicKeyHex: 'p', mode: 'writes', reason: 'r'} as never);
  check('server instructions: a member MAY pay once tag-free fees are switched on', ins.includes('may pay') && ins.includes('once tag-free fees are switched on') && !/also pays/.test(ins));
  check('server instructions: providerFee, no PRICE_TOO_HIGH, the assistant cannot set the bound', ins.includes('providerFee') && !ins.includes('PRICE_TOO_HIGH') && ins.includes('cannot set or raise the bound'));
  check('server instructions say there is no recovery tool and never to approve a recovery', /no recovery tool/.test(ins) && /Never approve or help complete an account recovery/.test(ins));
  const ro = buildServerInstructions({client: fake().client, identity: 'i', network: 'testnet', publicKeyHex: 'p', mode: 'read-only', reason: 'r'} as never);
  check('the recovery rule is stated in read-only mode too', /no recovery tool/.test(ro));
  check('no tool name mentions recovery or guardians', buildTools({client: fake().client, identity: 'i', network: 'testnet', publicKeyHex: 'p', mode: 'writes', reason: 'r', payInvoiceTool: true, marketsOptInTools: true} as never).every(t => !/recover|guardian/i.test(t.name)));
}

// ---------- 1b. The tag-free switch gate (chain-client readTagFreeFeesOn): OFF changes nothing, ON binds the transfer fee ----------
{
  // OFF, explicitly read: send() gets exactly what it got before the gate.
  const off = fake({tagFree: false});
  await toolFor(off.client).handler(SEND);
  check('gate OFF: send() gets the withdrawal-only bound and no maxTenantFee, as before',
    JSON.stringify(off.sends()[0]) === JSON.stringify({...PLAIN, maxWithdrawalTenantFee: '207'}), JSON.stringify(off.sends()[0]));
  // A switch read that fails is OFF.
  const down = fake({tagFree: 'throws'});
  await toolFor(down.client).handler(SEND);
  check('gate read fails: OFF, the same arguments', JSON.stringify(down.sends()[0]) === JSON.stringify({...PLAIN, maxWithdrawalTenantFee: '207'}));
  // A hub sender never reads the switch (nothing to bind).
  const hub = fake({tagFree: true, quote: null, tenant: null});
  await toolFor(hub.client).handler(SEND);
  check('gate ON, hub sender: no switch read, sent as before', !hub.called('readTagFreeFeesOn') && JSON.stringify(hub.sends()[0]) === JSON.stringify(PLAIN));
}
{
  // ON: both bounds, each the server's own quote for its route (105 transfer, 207 withdrawal, both <= 3% of 1000000).
  const on = fake({tagFree: true, settledOn: 'ledger', tenant: {shardId: 'SHARD-1', quote: {fee: '105', total: '1000105'}}});
  const out = await toolFor(on.client).handler({...SEND, maxTenantFee: '999999'}) as any;
  check('gate ON: send() gets maxTenantFee = the quoted transfer fee and maxWithdrawalTenantFee = the quoted withdrawal fee',
    JSON.stringify(on.sends()[0]) === JSON.stringify({...PLAIN, maxTenantFee: '105', maxWithdrawalTenantFee: '207'}), JSON.stringify(on.sends()[0]));
  check('gate ON, settled on the ledger: the transfer fee and the bound signed for it are reported',
    JSON.stringify(out.providerFee) === JSON.stringify({raw: '105', amount: '0.000105', decimals: 6, shardId: 'SHARD-1', signedCap: '105'}), JSON.stringify(out.providerFee));
  const l1 = fake({tagFree: true});
  const outL1 = await toolFor(l1.client).handler(SEND) as any;
  check('gate ON, settled on L1: the withdrawal bound is the one reported', outL1.providerFee?.signedCap === '207');
  // A transfer fee above 3% (30001 > 30000) is not bound: the ledger's own limit applies, as before.
  const dear = fake({tagFree: true, quote: {...QUOTE, transfer: {fee: '30001'}}});
  await toolFor(dear.client).handler(SEND);
  check('gate ON, a transfer quote above 3%: no maxTenantFee', JSON.stringify(dear.sends()[0]) === JSON.stringify({...PLAIN, maxWithdrawalTenantFee: '207'}));
}
{
  // transfer_on_ledger, OFF: exactly the arguments it had before the gate, no quote, no providerFee key.
  const args = {to: 'c'.repeat(64), chain: 'niles', amount: '1'};
  const BEFORE = {to: 'c'.repeat(64), chain: 'niles', amount: '1', token: undefined, ref: undefined};
  for (const tagFree of [undefined, false, 'throws'] as const) {
    const f = fake(tagFree === undefined ? {} : {tagFree});
    const out = await transferTool(f.client).handler({...args, maxTenantFee: '999999'}) as any;
    const sent = f.calls.find(c => c.method === 'transferOnLedger')!.args[0];
    check(`transfer_on_ledger, gate ${String(tagFree ?? 'absent')}: the SDK gets exactly the old arguments (no cap)`, JSON.stringify(sent) === JSON.stringify(BEFORE) && !('maxTenantFee' in sent), JSON.stringify(sent));
    check(`transfer_on_ledger, gate ${String(tagFree ?? 'absent')}: no quote read, the old result shape`, !f.called('quoteTenantFee') && JSON.stringify(out) === JSON.stringify({status: 'ok', umid: 'UMID-L2'}), JSON.stringify(out));
  }
  // ON: the server's quoted transfer fee (1 TRX = 1000000; 105 <= 30000) is the cap; the result reports it.
  const on = fake({tagFree: true, tenant: {shardId: 'SHARD-1', quote: {fee: '105', total: '1000105'}}});
  const out = await transferTool(on.client).handler({...args, maxTenantFee: '1'}) as any;
  const sent = on.calls.find(c => c.method === 'transferOnLedger')!.args[0];
  check('transfer_on_ledger, gate ON: quoted with the raw amount', JSON.stringify(on.calls.find(c => c.method === 'quoteTenantFee')!.args) === JSON.stringify([{amountRaw: '1000000'}]));
  check("transfer_on_ledger, gate ON: maxTenantFee is the server's quote, never the caller's", sent.maxTenantFee === '105', JSON.stringify(sent));
  check('transfer_on_ledger, gate ON: the fee and the cap signed are reported',
    JSON.stringify(out) === JSON.stringify({status: 'ok', umid: 'UMID-L2', providerFee: {raw: '105', amount: '0.000105', decimals: 6, shardId: 'SHARD-1', signedCap: '105'}}), JSON.stringify(out));
  const held = fake({tagFree: true, tenant: {shardId: 'SHARD-1', quote: {fee: '105', total: '1000105'}}, proposal: {id: 'P'}});
  const heldOut = await transferTool(held.client).handler(args) as any;
  check('transfer_on_ledger, gate ON, co-sign held: still awaiting_cosign, with the fee it holds', heldOut.status === 'awaiting_cosign' && heldOut.providerFee?.raw === '105');
  const dear = fake({tagFree: true, quote: {...QUOTE, transfer: {fee: '30001'}}});
  await transferTool(dear.client).handler(args);
  check('transfer_on_ledger, gate ON, a quote above 3%: no cap (the ledger limit applies)', !('maxTenantFee' in dear.calls.find(c => c.method === 'transferOnLedger')!.args[0]));
  const hub = fake({tagFree: true, quote: null});
  await transferTool(hub.client).handler(args);
  check('transfer_on_ledger, gate ON, hub sender: no cap', !('maxTenantFee' in hub.calls.find(c => c.method === 'transferOnLedger')!.args[0]));
  const blip = fake({tagFree: true, quoteThrows: new Error('TENANT_READ_FAILED')});
  await transferTool(blip.client).handler(args);
  check('transfer_on_ledger, gate ON, quote unreadable: sent with no cap, as before', !('maxTenantFee' in blip.calls.find(c => c.method === 'transferOnLedger')!.args[0]));
  const desc = transferTool(fake().client).description;
  for (const phrase of ['PROVIDER FEE', 'once tag-free fees are switched on', 'providerFee', 'you cannot set or raise it', 'never charges more than 3%']) {
    check(`transfer_on_ledger's description says: ${phrase}`, desc.includes(phrase));
  }
  check('transfer_on_ledger has no maxTenantFee input', !('maxTenantFee' in transferTool(fake().client).inputSchema));
}
{
  // REST transferOnLedger: the same path; a posted cap or tenancy is dropped, the server's quote is signed when ON.
  const rest = REST_METHODS.find(m => m.name === 'transferOnLedger')!;
  const body = {to: 'c'.repeat(64), chain: 'niles', amount: '1', maxTenantFee: '1', tenant: {id: 'd'.repeat(64)}, repeat: true};
  const off = fake({tagFree: false});
  await rest.call(off.client as never, body, {maxProviderFeeBps: 300});
  check('REST transferOnLedger, gate OFF: exactly the posted fields less repeat, cap and tenancy',
    JSON.stringify(off.calls.find(c => c.method === 'transferOnLedger')!.args[0]) === JSON.stringify({to: 'c'.repeat(64), chain: 'niles', amount: '1'}));
  const on = fake({tagFree: true});
  await rest.call(on.client as never, body, {maxProviderFeeBps: 300});
  check("REST transferOnLedger, gate ON: the server's quoted transfer fee is the cap",
    JSON.stringify(on.calls.find(c => c.method === 'transferOnLedger')!.args[0]) === JSON.stringify({to: 'c'.repeat(64), chain: 'niles', amount: '1', maxTenantFee: '105'}));
}

// ---------- 2. Config: VARNIR_MAX_PROVIDER_FEE_BPS accepts only 300 for now ----------
{
  const base = {VARNIR_PRIVATE_KEY: '11'.repeat(32), VARNIR_IDENTITY: 'id', VARNIR_NETWORK: 'testnet'};
  check('config: VARNIR_MAX_PROVIDER_FEE_BPS defaults to 300 (the ledger limit)', loadConfig(base).maxProviderFeeBps === 300);
  check('config: 300 is accepted', loadConfig({...base, VARNIR_MAX_PROVIDER_FEE_BPS: '300'}).maxProviderFeeBps === 300);
  for (const bad of ['0', '50', '299', '301', '1.5', '-1', 'abc']) {
    let err: unknown;
    try { loadConfig({...base, VARNIR_MAX_PROVIDER_FEE_BPS: bad}); } catch (e) { err = e; }
    check(`config: ${JSON.stringify(bad)} stops the server (ConfigError: only 300 until the switch-on)`, err instanceof ConfigError && /only 300/.test((err as Error).message));
  }
}

// ---------- 3. The real chain-client against stubbed ledger nodes: the shard is worked out locally ----------
const NODES = VARNIR_NETWORKS.testnet.ledgerNodes;
const TENANT = 'a'.repeat(64);
const PEER = 'c'.repeat(64);
const L1_TO = '0x' + 'ab'.repeat(20);
const OFF_REFUSAL = 'Tenants - a shard named without a tenant id needs tag-free fees (tenantFeeFromIdentity), which are not on';
const REJECT_OFF = {$umid: 'umid-x', $summary: {commit: 0, vote: 0, errors: [OFF_REFUSAL]}, $streams: {new: [], updated: []}};
const tenantMaster = (feeConfig: Record<string, unknown>) => ({
  kind: 'varnir.tenant', tenantId: TENANT, suspended: false, signing: {mode: 'membership', leaseMs: 30 * 24 * 3600_000},
  feeConfig: {version: 2, shards: 4, rates: {transfer: {bps: 100, flat: '5'}, withdrawal: {bps: 200, flat: '7'}}, ...feeConfig},
});
// The member record: tm.h = sha256(tenantId | subId | sender | 'varnir.tenant.member'), tm.m names the tenancy.
const memberDoc = (id: string) => ({_id: id, tm: {h: h(`${TENANT}||${id}|varnir.tenant.member`), issued: 5, m: TENANT}});

async function realSend(
  docsFor: (id: string) => Record<string, Record<string, unknown>>,
  opts: {postReply?: (tx: any) => unknown; lookup?: (n: number) => {status: number; body: unknown}; tool?: string; args?: (id: string) => Record<string, unknown>} = {},
) {
  clearTagFreeSwitchCache();
  const key = VarnirClient.generateKey();
  const id = VarnirClient.computeIdentity(key.publicKeyHex);
  const docs = docsFor(id);
  const requests: Array<{url: string; method: string; body: any}> = [];
  let lookups = 0;
  const original = globalThis.fetch;
  const reply = (status: number, body: unknown) => ({ok: status >= 200 && status < 300, status, json: async () => body, text: async () => JSON.stringify(body)});
  globalThis.fetch = (async (url: string, init?: {method?: string; body?: string}) => {
    const u = String(url);
    const body = init?.body !== undefined ? JSON.parse(String(init.body)) : undefined;
    requests.push({url: u, method: init?.method ?? 'GET', body});
    if (NODES.some(n => u.startsWith(n)) && u.endsWith('/a/stream')) {
      const out: unknown[] = [];
      for (const sid of body.$streams as string[]) {
        const bare = sid.replace(/:stream$/, '');
        if (!docs[bare]) continue;
        out.push(sid.endsWith(':stream') ? {_id: sid, _rev: '3-meta', name: 'activity', authorities: [], txs: [], umid: 'u-3'} : {...docs[bare], _id: bare, _rev: `3-${'0'.repeat(32)}`});
      }
      return reply(200, out);
    }
    if (body?.$tx) {
      const scripted = opts.postReply?.(body.$tx);
      return reply(200, scripted ?? {$umid: 'umid-1', $summary: {commit: 4}, $streams: {new: [], updated: []}});
    }
    if (u.endsWith('/book/orders')) return reply(200, []);
    if (u.includes('/wallets/by-address/') && opts.lookup) { const r = opts.lookup(++lookups); return reply(r.status, r.body); }
    return reply(404, {status: 404, error: 'not found'}); // includes /wallets/by-address/...: not a Varnir wallet
  }) as unknown as typeof globalThis.fetch;
  try {
    const client = new VarnirClient({network: 'testnet', identity: id, privateKeyHex: key.privateKeyHex});
    const out = await toolNamed(opts.tool ?? 'send')(client, {identity: id}).handler(opts.args?.(id) ?? {chain: 'sep', to: L1_TO, amount: '0.00000000000001'}) as any;
    return {id, out, requests, sent: requests.filter(r => r.body?.$tx).map(r => r.body)};
  } finally {
    globalThis.fetch = original;
  }
}

// 0.00000000000001 SEP at 18 decimals = 10000 smallest units; rates.withdrawal 200 bps + 7 flat = 207 (<= 300, 3%).
const isNode = (u: string) => NODES.some(n => u.startsWith(n));
const isLookup = (u: string) => u.includes(`/wallets/by-address/SEP/${L1_TO}`);
{
  const r = await realSend(id => ({[TENANT]: tenantMaster({}), [id]: memberDoc(id)}));
  const shard = h(TENANT + 'tenant.shard.' + (parseInt(h(r.id).slice(0, 8), 16) % 4));
  check("real client, default settings: a member's L1 send is sent", r.out.status === 'sent', JSON.stringify(r.out));
  check('real client: one transaction, signed by this identity', r.sent.length === 1 && typeof r.sent[0].$sigs[r.id] === 'string');
  const tx = r.sent[0]?.$tx ?? {};
  check('real client: the shard in the signed transaction equals the one worked out independently (hashed index)', tx.$o?.tenant?.$stream === shard, `${JSON.stringify(tx.$o)} vs ${shard}`);
  check("real client: the withdrawal bound is the server's quote (207), with no tenancy id (the member-paid kind)", JSON.stringify(tx.$i?.owner?.tenant) === JSON.stringify({version: 2, maxFee: '207'}));
  check('real client: no $i.tenant and no $r.tenant', tx.$i?.tenant === undefined && tx.$r?.tenant === undefined);
  check('real client: the result reports the fee and that shard', JSON.stringify(r.out.providerFee) === JSON.stringify({raw: '207', amount: '0.000000000000000207', decimals: 18, shardId: shard, signedCap: '207'}), JSON.stringify(r.out.providerFee));
  // Every tenancy and shard input came from the ledger nodes. The only other requests are send()'s own by-address route
  // lookup and its advisory open-orders read (/book/orders); neither carries tenancy data.
  const offNode = r.requests.filter(q => !isNode(q.url));
  check('real client: every off-node request is send()\'s route lookup or the advisory order-book read (GETs)', offNode.every(q => (isLookup(q.url) || q.url.endsWith('/book/orders')) && q.method === 'GET'), JSON.stringify(offNode.map(q => q.url)));
  check('real client: no request outside the ledger nodes mentions a tenant or shard', offNode.every(q => !/tenant|shard/i.test(q.url) && q.body === undefined));
  check("real client: the server adds no route lookup of its own (one gatewayGet: one request per gateway on a 404)", r.requests.filter(q => isLookup(q.url)).length === VARNIR_NETWORKS.testnet.gateways.length);
  check('real client: the tenancy was read with POST /a/stream from the nodes', r.requests.some(q => isNode(q.url) && q.url.endsWith('/a/stream') && q.body.$streams.includes(TENANT)));
  check('real client: no gateway stream read (/console/stream)', !r.requests.some(q => q.url.includes('/console/stream')));
  check('real client: the transaction went to a ledger node', r.requests.filter(q => q.body?.$tx).every(q => isNode(q.url)));
}
{
  // A priority (reserved) shard: the master's priority map names this sender's index 257.
  const r = await realSend(id => ({[TENANT]: tenantMaster({priority: {[id]: 257}}), [id]: memberDoc(id)}));
  const shard = h(TENANT + 'tenant.shard.257');
  check('real client: a priority-mapped member names the reserved shard worked out independently', r.sent[0]?.$tx?.$o?.tenant?.$stream === shard, JSON.stringify(r.sent[0]?.$tx?.$o));
  check('real client: the priority shard is the one reported', r.out.providerFee?.shardId === shard);
}
{
  // Switch OFF, DEFAULT settings: the ledger refuses the shard; chain-client sends the plain withdrawal, as it did before.
  const r = await realSend(id => ({[TENANT]: tenantMaster({}), [id]: memberDoc(id)}), {postReply: tx => (tx.$o?.tenant ? REJECT_OFF : undefined)});
  const last = r.sent[r.sent.length - 1]?.$tx ?? {};
  check('real client, switch OFF, default settings: sent, not refused', r.out.status === 'sent', JSON.stringify(r.out));
  check('real client, switch OFF: the transaction that went out is the plain withdrawal (no shard, no bound, no tenant)',
    r.sent.length === 2 && last.$o === undefined && last.$i?.owner?.tenant === undefined && last.$r?.tenant === undefined && last.$i?.owner?.amount === '10000' && last.$i?.owner?.to === L1_TO);
  check('real client, switch OFF: no provider fee reported', r.out.providerFee === null);
}
{
  // Switch OFF, a flat fee above 3% (400 on 10000 = 4%): not refused, no bound; the plain withdrawal goes out, as before.
  const dear = tenantMaster({rates: {withdrawal: {bps: 0, flat: '400'}}});
  const r = await realSend(id => ({[TENANT]: dear, [id]: memberDoc(id)}), {postReply: tx => (tx.$o?.tenant ? REJECT_OFF : undefined)});
  check('real client, switch OFF, a quote above 3%: sent, not refused', r.out.status === 'sent', JSON.stringify(r.out));
  check('real client, a quote above 3%: the first attempt carries no bound (the ledger\'s own 3% limit applies)', JSON.stringify(r.sent[0]?.$tx?.$i?.owner?.tenant) === JSON.stringify({version: 2}));
  check('real client, switch OFF, a quote above 3%: the plain withdrawal went out', r.sent.length === 2 && r.sent[1].$tx.$o === undefined && r.sent[1].$tx.$i.owner.tenant === undefined);
}
{
  // The lookup flips (first answer "not a Varnir wallet", every later one a Varnir wallet), so send() goes on the LEDGER
  // route: the withdrawal-only bound is never signed there, so the transfer is not the tagged (charged) form.
  const r = await realSend(id => ({[TENANT]: tenantMaster({}), [id]: memberDoc(id), [PEER]: {_id: PEER}}), {
    lookup: n => (n === 1 ? {status: 404, body: {status: 404, error: 'not found'}} : {status: 200, body: {id: 'w'.repeat(64), owner: PEER}}),
  });
  const tx = r.sent[0]?.$tx ?? {};
  check('real client, lookup flips to a Varnir wallet: settled on the ledger', r.out.status === 'sent' && r.sent.length === 1 && tx.$entry === 'transfer', JSON.stringify(r.out));
  check('real client, ledger route: no maxFee and no tenancy id (never the tagged form)', tx.$i?.owner?.tenant?.maxFee === undefined && tx.$i?.owner?.tenant?.id === undefined, JSON.stringify(tx.$i?.owner?.tenant));
  check('real client, ledger route: no $r.tenant', tx.$r?.tenant === undefined);
  check('real client, ledger route: no bound reported', r.out.providerFee === null || r.out.providerFee.signedCap === null);
  // And with the switch OFF the ledger route goes out untagged, exactly as before.
  const off = await realSend(id => ({[TENANT]: tenantMaster({}), [id]: memberDoc(id), [PEER]: {_id: PEER}}), {
    lookup: () => ({status: 200, body: {id: 'w'.repeat(64), owner: PEER}}),
    postReply: t => (t.$o?.tenant ? REJECT_OFF : undefined),
  });
  const lastOff = off.sent[off.sent.length - 1]?.$tx ?? {};
  check('real client, ledger route, switch OFF: the untagged transfer went out, no tenancy fee', off.out.status === 'sent' && lastOff.$entry === 'transfer' && lastOff.$i?.owner?.tenant === undefined && lastOff.$o?.tenant === undefined && off.out.providerFee === null, JSON.stringify(off.out));
}
{
  // Not a member: the plain withdrawal, as before.
  const r = await realSend(id => ({[TENANT]: tenantMaster({}), [id]: {_id: id}}));
  const tx = r.sent[0]?.$tx ?? {};
  check('real client: a hub sender sends the plain withdrawal (no shard, no bound)', r.out.status === 'sent' && tx.$o === undefined && tx.$i?.owner?.tenant === undefined, JSON.stringify(r.out));
  check('real client: a hub sender reports providerFee null', r.out.providerFee === null);
}
{
  // The real chain-client, switch ON as the nodes serve it (`<CryptoTransfer>:data`, enabled true on all four):
  // 10000 SEP units; rates.transfer 100 bps + 5 flat = 105, rates.withdrawal 200 bps + 7 flat = 207 (both <= 3%).
  const CT_DATA = `${VARNIR_NETWORKS.testnet.contracts.cryptoTransfer}:data`;
  const switchOn = {[CT_DATA]: {data: {tenantFeeFromIdentity: {enabled: true}}}};
  const ledger = await realSend(id => ({[TENANT]: tenantMaster({}), [id]: memberDoc(id), [PEER]: {_id: PEER}, ...switchOn}), {
    lookup: () => ({status: 200, body: {id: 'w'.repeat(64), owner: PEER}}),
  });
  const tx = ledger.sent[0]?.$tx ?? {};
  check('real client, switch ON: the switch was read from the nodes', ledger.requests.some(q => isNode(q.url) && q.body?.$streams?.includes(CT_DATA)));
  check("real client, switch ON, ledger route: one transfer, its fee bound is the server's quoted transfer fee (105)",
    ledger.out.status === 'sent' && ledger.sent.length === 1 && tx.$entry === 'transfer' && tx.$i?.owner?.tenant?.maxFee === '105', JSON.stringify(tx.$i?.owner?.tenant));
  check('real client, switch ON, ledger route: the cap signed is the one reported', ledger.out.providerFee?.signedCap === '105' && ledger.out.providerFee?.raw === '105', JSON.stringify(ledger.out.providerFee));
  const l1 = await realSend(id => ({[TENANT]: tenantMaster({}), [id]: memberDoc(id), ...switchOn}));
  check('real client, switch ON, L1 route: the withdrawal bound is still the quoted withdrawal fee (207)',
    JSON.stringify(l1.sent[0]?.$tx?.$i?.owner?.tenant) === JSON.stringify({version: 2, maxFee: '207'}), JSON.stringify(l1.sent[0]?.$tx?.$i?.owner?.tenant));
  // transfer_on_ledger through the real client.
  const tol = await realSend(id => ({[TENANT]: tenantMaster({}), [id]: memberDoc(id), [PEER]: {_id: PEER}, ...switchOn}), {
    tool: 'transfer_on_ledger', args: () => ({to: PEER, chain: 'sep', amount: '0.00000000000001'}),
  });
  const t2 = tol.sent[0]?.$tx ?? {};
  check("real client, switch ON, transfer_on_ledger: signed with maxFee = the server's quote (105)",
    tol.out.status === 'ok' && tol.sent.length === 1 && t2.$i?.owner?.tenant?.maxFee === '105', JSON.stringify(tol.out));
  check('real client, switch ON, transfer_on_ledger: reports the fee and the cap', tol.out.providerFee?.raw === '105' && tol.out.providerFee?.signedCap === '105');
  // A fee that rose between the quote and the build: the cap is below the fee, refused before anything is signed.
  let reads = 0;
  const rose = await realSend(id => {
    const docs: Record<string, any> = {[id]: memberDoc(id), [PEER]: {_id: PEER}, ...switchOn};
    // The tenancy master: the first node read (the quote; the stub touches the doc twice per read) prices 105, every
    // later read (the build) prices 205.
    Object.defineProperty(docs, TENANT, {enumerable: true, get: () => (++reads <= 2 ? tenantMaster({}) : tenantMaster({rates: {transfer: {bps: 200, flat: '5'}, withdrawal: {bps: 200, flat: '7'}}}))});
    return docs;
  }, {tool: 'transfer_on_ledger', args: () => ({to: PEER, chain: 'sep', amount: '0.00000000000001'})});
  // Switch ON, L1 route, a withdrawal fee above 3% (flat 400 on 10000 = 4%) and a transfer fee within it (105): the L1
  // path refuses against the transfer bound before signing; the tool says why in plain words.
  const dearW = await realSend(id => ({[TENANT]: tenantMaster({rates: {transfer: {bps: 100, flat: '5'}, withdrawal: {bps: 0, flat: '400'}}}), [id]: memberDoc(id), ...switchOn}));
  check('real client, switch ON, withdrawal fee above 3%: refused with the plain message, nothing signed',
    dearW.out.status === 'error' && dearW.out.error?.code === 'VALIDATION' && dearW.out.error?.message === WITHDRAWAL_FEE_ABOVE_LIMIT && dearW.sent.length === 0, JSON.stringify(dearW.out));
  check('real client, switch ON, the fee rose after the quote: refused (VALIDATION), nothing signed',
    rose.out.status === 'error' && rose.out.error?.code === 'VALIDATION' && rose.sent.length === 0, JSON.stringify(rose.out));
  // Switch OFF as the nodes serve it today (no tenantFeeFromIdentity key): transfer_on_ledger goes untagged, as before.
  const today = await realSend(id => ({[TENANT]: tenantMaster({}), [id]: memberDoc(id), [PEER]: {_id: PEER}, [CT_DATA]: {data: {minFee: null}}}), {
    tool: 'transfer_on_ledger', args: () => ({to: PEER, chain: 'sep', amount: '0.00000000000001'}),
    postReply: t => (t.$o?.tenant ? REJECT_OFF : undefined),
  });
  const lastToday = today.sent[today.sent.length - 1]?.$tx ?? {};
  check('real client, switch OFF (as today): no cap on the first attempt, the untagged transfer went out, no providerFee',
    today.out.status === 'ok' && today.sent[0]?.$tx?.$i?.owner?.tenant?.maxFee === undefined && lastToday.$i?.owner?.tenant === undefined && !('providerFee' in today.out), JSON.stringify(today.out));
  clearTagFreeSwitchCache();
}
if (failed > 0) { console.error(`\n${failed} send provider-fee check(s) failed`); process.exit(1); }
console.log('\nAll send provider-fee checks passed');
