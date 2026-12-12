/**
 * INTERIM OPERATOR GUARD - expected to be removed (Adam, 2026-12-03). Everything about it lives in this file: the one
 * environment variable, its parsing and the one rule. Removing it is: delete this file and its calls
 * (`withdrawalBound` in tools.ts sendWithProviderFee and transferWithProviderFee, with their `maxProviderFeeBps`
 * parameter; pass the quoted fee straight through instead), then the plumbing that only carries the number:
 * `maxProviderFeeBps` in config.ts (ServerConfig, loadConfig), index.ts (toolCtx), tools.ts (ToolContext, the send
 * and transfer_on_ledger tools' argument), rest-methods.ts (`server` argument of `send` and `transferOnLedger`) and
 * rest.ts (the third argument to `method.call`). Nothing else reads it.
 *
 * VARNIR_MAX_PROVIDER_FEE_BPS: the most provider (tenancy) fee the server signs as a bound on one send, in basis points
 * of the amount sent. It accepts only 300 (the ledger's own limit on an unbound fee), which is also the default. The
 * rule: a quoted withdrawal fee within it is signed as the withdrawal-only bound (`maxWithdrawalTenantFee`), and, once
 * the ledger nodes say tag-free fees are on, a quoted transfer fee within it as `maxTenantFee` on a ledger transfer; a
 * quote above it is NOT refused and NOT signed, so the send goes out exactly as before this guard (with tag-free fees
 * off, the plain withdrawal or transfer; once they are on, the ledger refuses a fee above 3%).
 *
 * Why only 300, still: the server now reads the switch (chain-client readTagFreeFeesOn), so a lower limit could be
 * enforced by refusing only once the switch is on. But a refusal below 3% would stop sends a member's own tenancy
 * prices legitimately (a flat fee on a small amount), and who sets that limit (the operator, against its own
 * provider) is a product decision, not a client one. Recorded as a switch-on decision (the tag-free switch runbook,
 * CLIENTS): values below 300 stay refused at start-up until it is made.
 */
export const MAX_PROVIDER_FEE_ENV = 'VARNIR_MAX_PROVIDER_FEE_BPS';
const LEDGER_LIMIT_BPS = 300;

/** The operator's cap from the environment: unset or exactly 300. Throws a plain Error for anything else. */
export function maxProviderFeeBpsFrom(env: Record<string, string | undefined>): number {
  const v = env[MAX_PROVIDER_FEE_ENV]?.trim();
  if (!v) return LEDGER_LIMIT_BPS;
  if (v !== String(LEDGER_LIMIT_BPS)) {
    throw new Error(`${MAX_PROVIDER_FEE_ENV} accepts only 300 (the ledger's own 3% limit) for now; got ${JSON.stringify(v)}. A lower limit cannot be enforced without changing sends while tag-free fees are off; it is to be settled at the tag-free switch-on.`);
  }
  return LEDGER_LIMIT_BPS;
}

/** The withdrawal-only bound to sign for a quoted fee (both smallest units): the quote when within `bps` of the amount, else none. */
export function withdrawalBound(feeRaw: string, amountRaw: string, bps = LEDGER_LIMIT_BPS): string | undefined {
  return BigInt(feeRaw) * BigInt(10_000) <= BigInt(amountRaw) * BigInt(bps) ? feeRaw : undefined;
}
