import {z} from 'zod';
import {fromRawAmount, payInvoiceDocProblem, readStreamsFromNodes} from '@varnir/chain-client';
import {samePublicKey} from './key-match.js';
import {invoiceSpendRefusal} from './guard.js';
import {resolveDecimals} from './tools.js';
import type {ToolContext, ToolDef} from './tools.js';

/**
 * `pay_invoice`: pay one open Varnir invoice (hub or tenancy) from this key's Layer-2 balance (chain-client `payInvoice`, Varnir.CryptoTransfer
 * `payinvoice`, the invoices-paid-by-ledger-transfer design). Registered only with VARNIR_PAY_INVOICE_TOOL=on.
 *
 * Before anything is signed this tool: (1) reads the ledger's `payInvoice.enabled` switch from the configured gateways
 * and refuses unless at least two agree it is on and none says off (the scanner's rule, pay-with-balance.ts);
 * (2) reads the invoice from the ledger nodes and refuses an own, closed, expired or malformed one (payInvoiceDocProblem, tenancy: true);
 * (3) checks the key's spending policy against the invoice's asset, amount and merchant (guard.ts invoiceSpendRefusal);
 * (4) asks the SDK for a quote (quotePayInvoice, with this key) and pays with `maxPayerFee` = the quoted payer fee, so a rise
 * in the payer's own tenancy fee between quote and signing is PRICE_TOO_HIGH (decisions 2026-11-29, stage F).
 * The SDK decides the tag: a member of the invoice's own tenancy is tagged automatically, a member of another needs `tenant: {id}`,
 * and live-signing tenancies and revoked/suspended tenancies are refused by the SDK before signing. A tagged payment from a key
 * with a spending policy, or one that needs co-sign/treasury approval, is refused too while tag-free tenancy fees are off; with
 * them on (M-B, the held-fee decision for policy members) the SDK lets it through and the ledger enforces
 * the policy, raising an approval with the payer's fee held in escrow. The ledger repeats every check; these only refuse
 * early, plainly. Not yet proven live.
 */

type DefineTool = (
  name: string, title: string, description: string, write: boolean,
  inputSchema: z.ZodRawShape, fn: (a: Record<string, unknown>) => Promise<unknown>,
) => ToolDef;

const fail = (code: string, message: string) =>
  ({status: 'error' as const, error: {code, message, retryable: false, policy: false}});

const SWITCH_TIMEOUT_MS = 3_000;
const HEX64 = /^[0-9a-f]{64}$/;
const SAFE_ASSET = /^[A-Za-z0-9._:#-]{1,64}$/;

/** One gateway's answer to /payinvoice/switch: true, false, or null for anything that is not a plain boolean. */
async function readOneSwitch(baseUrl: string): Promise<boolean | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SWITCH_TIMEOUT_MS);
  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/payinvoice/switch`, {signal: controller.signal});
    if (!response.ok) return null;
    const body = (await response.json()) as {status?: unknown; payInvoiceEnabled?: unknown} | null;
    if (!body || body.status !== 'ok') return null;
    return typeof body.payInvoiceEnabled === 'boolean' ? body.payInvoiceEnabled : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** On only when at least `need` gateways say exactly true and none says false (contract data is node-local). Any doubt is off. */
export function agreedSwitch(answers: readonly (boolean | null)[], need = 2): boolean {
  let on = 0;
  for (const a of answers) {
    if (a === false) return false;
    if (a === true) on += 1;
  }
  return on >= need;
}

export function buildPayInvoiceTool(ctx: ToolContext, def: DefineTool): ToolDef {
  const {client} = ctx;

  const switchOn = async (): Promise<boolean> => {
    if (ctx.payInvoiceSwitch) return ctx.payInvoiceSwitch();
    const gateways = Array.from(new Set(client.config.gateways));
    return agreedSwitch(await Promise.all(gateways.map(readOneSwitch)));
  };

  const readDoc = async (id: string): Promise<{doc: Record<string, unknown> | null; why: string}> => {
    if (ctx.readInvoiceDoc) return ctx.readInvoiceDoc(id);
    const nodes = client.config.ledgerNodes;
    const reads = await readStreamsFromNodes(nodes, [id], {quorum: Math.min(2, nodes.length)});
    const r = reads.get(id)!;
    if (!r.ok) return {doc: null, why: r.reason};
    return {doc: r.doc as Record<string, unknown> | null, why: r.doc ? '' : 'not found on the agreeing ledger nodes'};
  };

  return def('pay_invoice', 'Pay an invoice from the balance',
    "Pay ONE open Varnir invoice (hub or tenancy) from this account's Layer-2 balance, by its 64-hex invoice id: a single ledger transaction, no Layer-1 transfer. " +
    'THIS SPENDS REAL BALANCE and is irreversible once settled. Call it once per invoice, only for an invoice the user asked you to pay, and confirm the amount, asset and merchant with the user first. ' +
    "Before signing, the server reads the invoice and checks this key's spending policy (asset allowlist, merchant allowlist, per-transaction and period limits); a refusal says which, and nothing is signed. " +
    "A tenancy invoice is paid too: the merchant's tenancy takes `serviceFee` (about the most) out of what the merchant receives, not from you. " +
    "If this account is a member of a tenancy, the payment carries that tenancy's tag and its own fee `payerFee`, taken from your balance on top of the amount: automatic when it is the invoice's own tenancy, otherwise pass `tenant: {id}` naming your tenancy (refused without it). `payerFee` is this account's provider fee: the server quotes it and signs that quote as the most that may be charged; tell the user. " +
    "Pass `maxPayerFee` (smallest units) to refuse a fee above what the user agreed. For a tenancy that signs every transfer itself the payment is refused and nothing is signed (pay the invoice's address on Layer 1). " +
    "A payment that names a tenancy from a key with a spending policy, or one that needs co-sign/treasury approval, is refused the same way unless the ledger's tag-free tenancy fees are on; when they are, the ledger checks the policy against the amount plus `payerFee`, and a payment over the co-sign threshold becomes a proposal ('awaiting_cosign') with `payerFee` held from the balance until it is confirmed (returned if it is voided or expires). " +
    "Refused while the ledger's payInvoice switch is off. " +
    "READ `status`: 'paid' means the payment went through. 'held' means this was a FIRST payment to this merchant: the amount is debited and reserved for 24 hours (see holdUntil) and is NOT final; the account owner can cancel a held first payment before it ends (the SDK's cancelHeldTransfer, or the wallet; this server has no tool for it). " +
    "'awaiting_cosign' means it is over the co-sign threshold, NOTHING MOVED, and a different key must confirm the proposal: do not call this again for that invoice, the proposal is pending a co-signer. OUTCOME_UNKNOWN means it may have committed: check before any retry and never pay twice.",
    true,
    {
      invoiceId: z.string().describe('The 64-character hex id of the invoice to pay (the id in its pay-page link).'),
      tenant: z.object({id: z.string()}).optional().describe("Only for a payer that is a member of a tenancy OTHER than the invoice's (or paying a hub invoice): that tenancy's 64-hex master id. Not needed for a member of the invoice's own tenancy."),
      maxPayerFee: z.string().optional().describe("The most the payer's own tenancy fee may be, in smallest units (a whole number, as a string). A higher fee is refused before signing."),
    },
    async a => {
      const invoiceId = String(a.invoiceId).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(invoiceId)) {
        return fail('VALIDATION', 'invoiceId must be the invoice id: 64 hex characters. Nothing was signed.');
      }

      const tenantArg = a.tenant === undefined || a.tenant === null ? undefined : (a.tenant as {id?: unknown});
      const tenantId = tenantArg === undefined ? undefined : String(tenantArg.id ?? '').trim().toLowerCase();
      if (tenantId !== undefined && !HEX64.test(tenantId)) {
        return fail('VALIDATION', "tenant.id must be the tenancy master's id: 64 hex characters. Nothing was signed.");
      }
      const bound = a.maxPayerFee === undefined || a.maxPayerFee === null ? undefined : String(a.maxPayerFee).trim();
      if (bound !== undefined && !/^(0|[1-9][0-9]*)$/.test(bound)) {
        return fail('VALIDATION', 'maxPayerFee must be a whole number of smallest units, as a string. Nothing was signed.');
      }

      if (!(await switchOn())) {
        return fail('PAY_INVOICE_OFF', "Paying an invoice from a balance is not switched on in the ledger (the payInvoice switch is off, or the gateways did not agree it is on). Nothing was signed. Ask the operator, or pay the invoice's address on Layer 1.");
      }

      const {doc, why} = await readDoc(invoiceId);
      if (!doc) {
        return fail('NOT_FOUND', `Invoice ${invoiceId} could not be read from the ledger nodes (${why || 'no answer'}). Nothing was signed.`);
      }
      const problem = payInvoiceDocProblem(invoiceId, ctx.identity, doc, Date.now(), {tenancy: true});
      if (problem.error) return fail(problem.error.code, `${problem.error.message} Nothing was signed.`);
      const {network, token, amount, creator, kind} = problem.fields;
      // The ledger reads these from a stream anyone may create invoices on: only plain asset spellings are echoed into a
      // result or a refusal text (Invoices allows '#native' or an alphanumeric address up to 64, a network of letters, digits, '-').
      if (!SAFE_ASSET.test(network) || !SAFE_ASSET.test(token)) {
        return fail('VALIDATION', "The invoice's network or token is not a plain asset code, so it is not paid from here. Nothing was signed.");
      }

      const keys = await client.listLedgerKeys();
      const mine = keys.find(k => samePublicKey(k.publicKey, ctx.publicKeyHex)) ?? null;
      const check = invoiceSpendRefusal(mine, {network, token, amountRaw: BigInt(amount), creator}, ctx.allowUnscopedKey === true);
      if (check.refusal) return {status: 'error' as const, error: check.refusal};

      const native = !token || token === '#native';
      const decimals = await resolveDecimals(client, network, native ? undefined : token);
      const invoice = {
        invoiceId, kind, merchant: creator, network, token: native ? 'native' : token,
        amountRaw: amount, amount: decimals === null ? null : fromRawAmount(amount, decimals),
      };

      // The SDK's own pre-sign path with this key: it reads the payer's tenancy, runs the approval check (a payment that names a
      // tenancy is raised for a co-signer only as a member's tagged payment with tag-free fees on, M-B) and prices the payer's own
      // fee. Nothing is signed. Then pay bound to that fee.
      const tenantOpt = tenantId ? {tenant: {id: tenantId}} : {};
      const quote = await client.quotePayInvoice(invoiceId, {...tenantOpt, publicKeyHex: ctx.publicKeyHex});
      if (bound !== undefined && BigInt(quote.payerFee) > BigInt(bound)) {
        return fail('PRICE_TOO_HIGH', `This account's tenancy fee for the payment is ${quote.payerFee} (smallest units), above the ${bound} allowed. Nothing was signed.`);
      }
      const paid = await client.payInvoice(invoiceId, {...tenantOpt, maxPayerFee: quote.payerFee});
      const fees = {serviceFee: paid.serviceFee, payerFee: paid.payerFee, shardIds: paid.shardIds};
      // A held first payment and a co-sign proposal both SUCCEED without a final payment: never report them as paid.
      if (paid.proposal) {
        return {
          status: 'awaiting_cosign', umid: paid.umid, proposal: paid.proposal, invoice, ...fees,
          message: "The payment was recorded but NO MONEY HAS MOVED. It is over this key's co-sign threshold or a treasury limit, so it is held as a proposal until a co-signing key confirms it. Tell the user the invoice has NOT been paid and that approval is needed.",
        };
      }
      if (paid.held) {
        return {
          status: 'held', umid: paid.umid, holdId: paid.holdId, holdUntil: paid.holdUntil, invoice, ...fees,
          message: `This was a first payment to this merchant, so it is HELD, not final: the amount is debited from the balance and the invoice is reserved until ${paid.holdUntil ?? 'the hold ends (24 hours)'}, then released to the merchant. The account owner can cancel it before then (the SDK's cancelHeldTransfer, or the wallet); this server has no tool for that. Tell the user it is pending, not settled.`,
        };
      }
      return {status: 'paid', umid: paid.umid, invoice, ...fees, message: 'The invoice was paid from the balance in one ledger transaction. It is settled and cannot be reversed from here.'};
    });
}
