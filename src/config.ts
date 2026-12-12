import {keyTypeOf} from '@varnir/chain-client';
import {redact} from './log.js';
import {maxProviderFeeBpsFrom} from './provider-fee-cap.js';

export {redact};

/** A configuration problem that must stop the process before it serves anything. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'ConfigError';
  }
}

export interface ServerConfig {
  privateKeyHex: string;
  identity: string;
  network: string;
  /** True only for the exact phrase `i-understand`. See the guard in guard.ts. */
  allowUnscopedKey: boolean;
  /**
   * VARNIR_MARKETS_OPT_IN_TOOLS: registers the prediction-market tools that post a bond or speak for the user to an
   * operator (market_resolve_vote, market_dispute, markets_join, markets_leave) and their REST methods. Off by default.
   */
  marketsOptInTools: boolean;
  /**
   * VARNIR_PAY_INVOICE_TOOL: registers the `pay_invoice` tool (pays an open hub invoice from this key's ledger balance).
   * Off by default. The ledger's own `payInvoice.enabled` switch must ALSO be on for a payment to go through.
   */
  payInvoiceTool: boolean;
  /** VARNIR_MARKETS_TENANT: the tenant whose markets markets_list browses when no tenantId is given. Optional. */
  marketsTenantId: string | null;
  /** VARNIR_MAX_PROVIDER_FEE_BPS, an INTERIM guard (provider-fee-cap.ts): the most provider fee one L1 send signs, in bps. Default 300. */
  maxProviderFeeBps: number;
  mcpStdio: boolean;
  mcpHttp: {enabled: false} | {enabled: true; port: number; host: string; token: string; remote: boolean};
  restApi:
    | {enabled: false}
    | {enabled: true; host: string; port: number; token: string; writes: boolean; remote: boolean};
}

type Env = Record<string, string | undefined>;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const MIN_TOKEN_LEN = 32;

function required(env: Env, name: string): string {
  const v = env[name]?.trim();
  if (!v) {
    throw new ConfigError(
      `${name} is required. Set it in the environment (a secret manager should supply it) and start again.`,
    );
  }
  return v;
}

/** `on`/`true`/`1` are on; anything else (including unset) is off. */
function flag(env: Env, name: string, fallback = false): boolean {
  const v = env[name]?.trim().toLowerCase();
  if (v === undefined || v === '') return fallback;
  return v === 'on' || v === 'true' || v === '1';
}

function port(env: Env, name: string, fallback: number): number {
  const v = env[name]?.trim();
  if (!v) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new ConfigError(`${name} must be an integer port in [1, 65535]; got ${JSON.stringify(v)}.`);
  }
  return n;
}

/**
 * Precedence: VARNIR_MCP_HTTP_PORT -> PORT -> 8787.
 *
 * Google Cloud Run and Azure Container Apps both inject a `PORT` environment
 * variable at container start and require the process to listen on exactly
 * that port - a container bound elsewhere is health-checked as down and
 * killed, regardless of what it's actually doing. This server's own knob is
 * VARNIR_MCP_HTTP_PORT (default 8787), which predates any cloud deployment
 * target and must keep working unchanged for stdio/local/self-hosted users
 * who set it deliberately. Falling back to PORT only when
 * VARNIR_MCP_HTTP_PORT is unset lets the same image boot correctly on either
 * platform without extra configuration, while an operator who explicitly
 * sets VARNIR_MCP_HTTP_PORT (e.g. to run two instances behind one host)
 * still gets exactly that value.
 *
 * The REST API's port (VARNIR_HTTP_API_PORT, default 8788) deliberately does
 * NOT get this same PORT fallback: a container only has one port that is
 * "the platform's" port (the one Cloud Run/ACA route traffic to and health
 * check), and the MCP HTTP server is that surface for a cloud deployment -
 * the REST API is off by default and, when enabled at all, is a secondary,
 * self-hosted-oriented surface that isn't part of the one-click cloud path.
 * Wiring PORT to REST's port too would silently break MCP whenever only one
 * of the two servers is meant to claim the platform's assigned port.
 */
function mcpHttpPort(env: Env): number {
  if (env.VARNIR_MCP_HTTP_PORT?.trim()) return port(env, 'VARNIR_MCP_HTTP_PORT', 8787);
  if (env.PORT?.trim()) return port(env, 'PORT', 8787);
  return 8787;
}

export function loadConfig(env: Env): ServerConfig {
  const privateKeyHex = required(env, 'VARNIR_PRIVATE_KEY');

  // Validate key format based on key type
  const keyType = keyTypeOf(privateKeyHex);
  if (keyType === 'secp256k1') {
    // secp256k1: must be hex
    if (!/^(0x)?[0-9a-fA-F]+$/.test(privateKeyHex)) {
      // Deliberately does not echo the value.
      throw new ConfigError('VARNIR_PRIVATE_KEY must be a hex string.');
    }
  } else {
    // Post-quantum: must be <type>:<secretKey>:<publicKey>
    const parts = privateKeyHex.split(':');
    // Two-part format is a public key (<type>:<publicKey>), not a private
    // key - but only when that second part is actually present. `<type>:`
    // alone (parts[1] === '') isn't a public key either; it's simply a
    // malformed private key, and must fall through to the generic format
    // error below rather than be misdiagnosed as "here is a public key."
    if (parts.length === 2 && parts[1]) {
      throw new ConfigError(`VARNIR_PRIVATE_KEY appears to be a public key (${keyType}). A private key is required.`);
    }
    if (parts.length !== 3 || !parts[1] || !parts[2]) {
      // Deliberately does not echo the value.
      throw new ConfigError(`VARNIR_PRIVATE_KEY must be a valid ${keyType} private key in the format <type>:<secretKey>:<publicKey>.`);
    }
  }

  const identity = required(env, 'VARNIR_IDENTITY');
  const network = required(env, 'VARNIR_NETWORK');

  const allowUnscopedKey = env.VARNIR_ALLOW_UNSCOPED_KEY?.trim() === 'i-understand';
  const marketsOptInTools = flag(env, 'VARNIR_MARKETS_OPT_IN_TOOLS');
  const payInvoiceTool = flag(env, 'VARNIR_PAY_INVOICE_TOOL');
  const marketsTenantId = env.VARNIR_MARKETS_TENANT?.trim() || null;
  if (marketsTenantId !== null && !/^[0-9a-f]{64}$/.test(marketsTenantId)) {
    throw new ConfigError('VARNIR_MARKETS_TENANT must be a tenant id: 64 lowercase hex characters.');
  }
  let maxProviderFeeBps: number;
  try {
    maxProviderFeeBps = maxProviderFeeBpsFrom(env);
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const mcpStdio = flag(env, 'VARNIR_MCP_STDIO', true);

  let mcpHttp: ServerConfig['mcpHttp'] = {enabled: false};
  if (flag(env, 'VARNIR_MCP_HTTP')) {
    const host = env.VARNIR_MCP_HTTP_HOST?.trim() || '127.0.0.1';
    const remote = !LOOPBACK.has(host);
    if (remote && env.VARNIR_MCP_HTTP_ALLOW_REMOTE?.trim() !== 'i-understand') {
      throw new ConfigError(
        `VARNIR_MCP_HTTP_HOST is ${host}, which is not loopback. Binding the MCP HTTP server to a reachable address exposes a money-moving endpoint to the network. Set VARNIR_MCP_HTTP_ALLOW_REMOTE=i-understand if that is genuinely what you want.`,
      );
    }
    // I4: mandatory even on loopback. VARNIR_MCP_HTTP=on alone used to put the
    // full write set on 127.0.0.1 with NO authentication - any other local
    // user or process on a shared host could move funds. REST already
    // requires a token unconditionally; MCP HTTP now matches it.
    const token = env.VARNIR_MCP_HTTP_TOKEN?.trim();
    if (!token) {
      throw new ConfigError(
        'VARNIR_MCP_HTTP is on but VARNIR_MCP_HTTP_TOKEN is not set. The MCP HTTP server moves money; it will not start without a token, even on loopback - anything else on the host could otherwise reach it unauthenticated.',
      );
    }
    if (token.length < MIN_TOKEN_LEN) {
      throw new ConfigError(
        `VARNIR_MCP_HTTP_TOKEN must be at least ${MIN_TOKEN_LEN} characters. A weak token on a money-moving endpoint is a misconfiguration, not a preference.`,
      );
    }
    mcpHttp = {
      enabled: true,
      port: mcpHttpPort(env),
      host,
      token,
      remote,
    };
  }

  let restApi: ServerConfig['restApi'] = {enabled: false};
  if (flag(env, 'VARNIR_HTTP_API')) {
    const token = env.VARNIR_HTTP_API_TOKEN?.trim();
    if (!token) {
      throw new ConfigError(
        'VARNIR_HTTP_API is on but VARNIR_HTTP_API_TOKEN is not set. The REST API moves money; it will not start without a token. There is no default and none is generated for you.',
      );
    }
    if (token.length < MIN_TOKEN_LEN) {
      throw new ConfigError(
        `VARNIR_HTTP_API_TOKEN must be at least ${MIN_TOKEN_LEN} characters. A weak token on a money-moving endpoint is a misconfiguration, not a preference.`,
      );
    }
    const host = env.VARNIR_HTTP_API_HOST?.trim() || '127.0.0.1';
    const remote = !LOOPBACK.has(host);
    if (remote && env.VARNIR_HTTP_API_ALLOW_REMOTE?.trim() !== 'i-understand') {
      throw new ConfigError(
        `VARNIR_HTTP_API_HOST is ${host}, which is not loopback. Binding the REST API to a reachable address exposes a money-moving endpoint to the network. Set VARNIR_HTTP_API_ALLOW_REMOTE=i-understand if that is genuinely what you want.`,
      );
    }
    restApi = {
      enabled: true,
      host,
      port: port(env, 'VARNIR_HTTP_API_PORT', 8788),
      token,
      writes: flag(env, 'VARNIR_HTTP_API_WRITES'),
      remote,
    };
  }

  return {privateKeyHex, identity, network, allowUnscopedKey, marketsOptInTools, payInvoiceTool, marketsTenantId, maxProviderFeeBps, mcpStdio, mcpHttp, restApi};
}
