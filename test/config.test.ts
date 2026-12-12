import {loadConfig, ConfigError, redact} from '../src/config.js';

let failed = 0;
function check(b: string, ok: boolean, d?: string) {
  if (ok) console.log(`✔️  PASS  ${b}`);
  else { failed++; console.error(`❌ FAIL  ${b}${d ? ` - ${d}` : ''}`); }
}
function throwsConfigError(b: string, env: Record<string, string | undefined>, needle: string) {
  try { loadConfig(env); check(b, false, 'expected a ConfigError, got none'); }
  catch (e) {
    const ok = e instanceof ConfigError && (e as Error).message.includes(needle);
    check(b, ok, ok ? undefined : `message was: ${(e as Error).message}`);
  }
}

const BASE = {
  VARNIR_PRIVATE_KEY: 'aa'.repeat(32),
  VARNIR_IDENTITY: 'identity-abc',
  VARNIR_NETWORK: 'testnet',
};
const TOKEN = 'x'.repeat(32);

// --- required vars ---
throwsConfigError('missing VARNIR_PRIVATE_KEY is refused by name', {...BASE, VARNIR_PRIVATE_KEY: undefined}, 'VARNIR_PRIVATE_KEY');
throwsConfigError('missing VARNIR_IDENTITY is refused by name', {...BASE, VARNIR_IDENTITY: undefined}, 'VARNIR_IDENTITY');
throwsConfigError('missing VARNIR_NETWORK is refused by name', {...BASE, VARNIR_NETWORK: undefined}, 'VARNIR_NETWORK');

// --- key validation ---
// secp256k1 hex keys
check('a valid secp256k1 hex key loads', loadConfig({...BASE, VARNIR_PRIVATE_KEY: 'aa'.repeat(32)}).privateKeyHex === 'aa'.repeat(32));
check('a valid secp256k1 key with 0x prefix loads', loadConfig({...BASE, VARNIR_PRIVATE_KEY: '0x' + 'aa'.repeat(32)}).privateKeyHex === '0x' + 'aa'.repeat(32));

// Post-quantum (Falcon-512) keys
const falcon512Key = 'falcon-512:aGVsbG8d:d29ybGQ=';
check('a valid Falcon-512 private key loads', loadConfig({...BASE, VARNIR_PRIVATE_KEY: falcon512Key}).privateKeyHex === falcon512Key);

// Rejection cases
throwsConfigError('a non-hex private key is refused', {...BASE, VARNIR_PRIVATE_KEY: 'nothex!!'}, 'VARNIR_PRIVATE_KEY');
throwsConfigError('a Falcon-512 public key (two parts) is refused', {...BASE, VARNIR_PRIVATE_KEY: 'falcon-512:d29ybGQ='}, 'public key');
throwsConfigError('a Falcon-512 with empty secret key is refused', {...BASE, VARNIR_PRIVATE_KEY: 'falcon-512::d29ybGQ='}, 'falcon-512');
// The real empty-public-key input is THREE parts with an empty third part
// (`<type>:<secretKey>:`). `falcon-512:aGVsbG8=` (used here previously) is
// only TWO parts, so it actually hits the "appears to be a public key"
// branch above instead of this one - both branches happen to mention
// "falcon-512" in their message, which is exactly how that miss stayed
// green. The two-part case above is the one that belongs to that branch.
throwsConfigError('a Falcon-512 with empty public key is refused', {...BASE, VARNIR_PRIVATE_KEY: 'falcon-512:aGVsbG8=:'}, 'falcon-512');
// `<type>:` alone (an empty second part) is not a public key either - it
// must fall through to the generic format error, not be misdiagnosed as
// "here is a public key, use a private key instead."
{
  try {
    loadConfig({...BASE, VARNIR_PRIVATE_KEY: 'falcon-512:'});
    check('a Falcon-512 key with only the type prefix is refused', false, 'expected a ConfigError, got none');
  } catch (e) {
    check('a Falcon-512 key with only the type prefix is refused', e instanceof ConfigError);
    const msg = (e as Error).message;
    check('a Falcon-512 key with only the type prefix is diagnosed as malformed, not as a public key',
      !msg.includes('public key'), `message was: ${msg}`);
  }
}

// Verify no error messages leak the key value
function checkNoKeyLeak(testName: string, env: Record<string, string | undefined>, keyValue: string) {
  let threw = false;
  try { loadConfig(env); }
  catch (e) {
    threw = true;
    const msg = (e as Error).message;
    const leaked = msg.includes(keyValue);
    check(testName, !leaked, leaked ? `ERROR MESSAGE LEAKED KEY: ${msg}` : undefined);
  }
  // The leak check above only ever runs inside the catch - if the input were
  // ever accepted instead of rejected, it would silently record zero checks
  // and this whole test would stay green without ever having looked at
  // anything. Assert the rejection itself too, so that can't happen.
  check(`${testName} - input was rejected`, threw, 'loadConfig did not throw; the leak check above never ran');
}
checkNoKeyLeak('secp256k1 error does not leak key', {...BASE, VARNIR_PRIVATE_KEY: 'badhex!!'}, 'badhex!!');
checkNoKeyLeak('Falcon-512 error does not leak key', {...BASE, VARNIR_PRIVATE_KEY: 'falcon-512:incomplete'}, 'falcon-512:incomplete');

// --- defaults ---
const base = loadConfig(BASE);
check('stdio MCP is on by default', base.mcpStdio === true);
check('HTTP MCP is off by default', base.mcpHttp.enabled === false);
check('the REST API is OFF by default', base.restApi.enabled === false);
check('unscoped keys are not allowed by default', base.allowUnscopedKey === false);

// --- REST gating ---
throwsConfigError('REST enabled without a token refuses to boot', {...BASE, VARNIR_HTTP_API: 'on'}, 'VARNIR_HTTP_API_TOKEN');
throwsConfigError('a REST token under 32 chars refuses to boot', {...BASE, VARNIR_HTTP_API: 'on', VARNIR_HTTP_API_TOKEN: 'short'}, '32');
throwsConfigError('a non-loopback bind without the override refuses to boot',
  {...BASE, VARNIR_HTTP_API: 'on', VARNIR_HTTP_API_TOKEN: TOKEN, VARNIR_HTTP_API_HOST: '0.0.0.0'},
  'VARNIR_HTTP_API_ALLOW_REMOTE');
throwsConfigError('a wrong ALLOW_REMOTE value still refuses to boot',
  {...BASE, VARNIR_HTTP_API: 'on', VARNIR_HTTP_API_TOKEN: TOKEN, VARNIR_HTTP_API_HOST: '0.0.0.0', VARNIR_HTTP_API_ALLOW_REMOTE: 'yes'},
  'VARNIR_HTTP_API_ALLOW_REMOTE');

const rest = loadConfig({...BASE, VARNIR_HTTP_API: 'on', VARNIR_HTTP_API_TOKEN: TOKEN});
check('an enabled REST API binds loopback by default', rest.restApi.enabled && rest.restApi.host === '127.0.0.1');
check('REST writes are off by default even when the API is on', rest.restApi.enabled && rest.restApi.writes === false);
check('REST defaults to port 8788', rest.restApi.enabled && rest.restApi.port === 8788);

const remote = loadConfig({...BASE, VARNIR_HTTP_API: 'on', VARNIR_HTTP_API_TOKEN: TOKEN,
  VARNIR_HTTP_API_HOST: '0.0.0.0', VARNIR_HTTP_API_ALLOW_REMOTE: 'i-understand', VARNIR_HTTP_API_WRITES: 'on'});
check('the exact override string permits a non-loopback bind', remote.restApi.enabled && remote.restApi.host === '0.0.0.0');
check('a remote bind is flagged as remote for the boot warning', remote.restApi.enabled && remote.restApi.remote === true);
check('REST writes turn on explicitly', remote.restApi.enabled && remote.restApi.writes === true);

// --- MCP HTTP ---
// I4: the token is now mandatory whenever VARNIR_MCP_HTTP=on, even on
// loopback - VARNIR_MCP_HTTP=on alone used to put the full write set on
// 127.0.0.1 with no authentication at all.
throwsConfigError('MCP HTTP without a token refuses to boot, even on loopback',
  {...BASE, VARNIR_MCP_HTTP: 'on'}, 'VARNIR_MCP_HTTP_TOKEN');
throwsConfigError('a loopback MCP HTTP token under 32 chars refuses to boot',
  {...BASE, VARNIR_MCP_HTTP: 'on', VARNIR_MCP_HTTP_TOKEN: 'short'}, '32');

const mh = loadConfig({...BASE, VARNIR_MCP_HTTP: 'on', VARNIR_MCP_HTTP_TOKEN: TOKEN});
check('MCP HTTP turns on with default port 8787', mh.mcpHttp.enabled && mh.mcpHttp.port === 8787);
check('MCP HTTP binds loopback by default', mh.mcpHttp.enabled && mh.mcpHttp.host === '127.0.0.1');
check('MCP HTTP token is required and kept even on loopback', mh.mcpHttp.enabled && mh.mcpHttp.token === TOKEN);
check('MCP HTTP loopback is not flagged as remote', mh.mcpHttp.enabled && mh.mcpHttp.remote === false);

throwsConfigError('a non-loopback MCP HTTP host without the override refuses to boot',
  {...BASE, VARNIR_MCP_HTTP: 'on', VARNIR_MCP_HTTP_TOKEN: TOKEN, VARNIR_MCP_HTTP_HOST: '0.0.0.0'},
  'VARNIR_MCP_HTTP_ALLOW_REMOTE');
throwsConfigError('a wrong MCP HTTP ALLOW_REMOTE value still refuses to boot',
  {...BASE, VARNIR_MCP_HTTP: 'on', VARNIR_MCP_HTTP_TOKEN: TOKEN, VARNIR_MCP_HTTP_HOST: '0.0.0.0', VARNIR_MCP_HTTP_ALLOW_REMOTE: 'yes'},
  'VARNIR_MCP_HTTP_ALLOW_REMOTE');
throwsConfigError('a remote MCP HTTP bind without a token refuses to boot',
  {...BASE, VARNIR_MCP_HTTP: 'on', VARNIR_MCP_HTTP_HOST: '0.0.0.0', VARNIR_MCP_HTTP_ALLOW_REMOTE: 'i-understand'},
  'VARNIR_MCP_HTTP_TOKEN');
throwsConfigError('a remote MCP HTTP token under 32 chars refuses to boot',
  {...BASE, VARNIR_MCP_HTTP: 'on', VARNIR_MCP_HTTP_HOST: '0.0.0.0', VARNIR_MCP_HTTP_ALLOW_REMOTE: 'i-understand', VARNIR_MCP_HTTP_TOKEN: 'short'},
  '32');

const mcpRemote = loadConfig({...BASE, VARNIR_MCP_HTTP: 'on', VARNIR_MCP_HTTP_HOST: '0.0.0.0', VARNIR_MCP_HTTP_ALLOW_REMOTE: 'i-understand', VARNIR_MCP_HTTP_TOKEN: TOKEN});
check('the exact MCP HTTP override permits a non-loopback bind', mcpRemote.mcpHttp.enabled && mcpRemote.mcpHttp.host === '0.0.0.0');
check('a remote MCP HTTP bind is flagged as remote for the boot warning', mcpRemote.mcpHttp.enabled && mcpRemote.mcpHttp.remote === true);

// --- MCP HTTP port / PORT fallback (Cloud Run, Azure Container Apps) ---
// Both platforms inject PORT and require the container to listen on it;
// VARNIR_MCP_HTTP_PORT must still win when the operator sets it explicitly.
const mhDefaultPort = loadConfig({...BASE, VARNIR_MCP_HTTP: 'on', VARNIR_MCP_HTTP_TOKEN: TOKEN});
check('MCP HTTP falls back to 8787 when neither VARNIR_MCP_HTTP_PORT nor PORT is set',
  mhDefaultPort.mcpHttp.enabled && mhDefaultPort.mcpHttp.port === 8787);
check('MCP HTTP uses PORT when VARNIR_MCP_HTTP_PORT is unset',
  (loadConfig({...BASE, VARNIR_MCP_HTTP: 'on', VARNIR_MCP_HTTP_TOKEN: TOKEN, PORT: '9000'}).mcpHttp as {port: number}).port === 9000);
check('an explicit VARNIR_MCP_HTTP_PORT still wins over PORT',
  (loadConfig({...BASE, VARNIR_MCP_HTTP: 'on', VARNIR_MCP_HTTP_TOKEN: TOKEN, PORT: '9000', VARNIR_MCP_HTTP_PORT: '7000'}).mcpHttp as {port: number}).port === 7000);

// --- port validation ---
throwsConfigError('a non-numeric MCP HTTP port refuses to boot', {...BASE, VARNIR_MCP_HTTP: 'on', VARNIR_MCP_HTTP_TOKEN: TOKEN, VARNIR_MCP_HTTP_PORT: 'not-a-number'}, 'VARNIR_MCP_HTTP_PORT');
throwsConfigError('a port over 65535 refuses to boot', {...BASE, VARNIR_HTTP_API: 'on', VARNIR_HTTP_API_TOKEN: TOKEN, VARNIR_HTTP_API_PORT: '99999'}, 'VARNIR_HTTP_API_PORT');
throwsConfigError('a port of 0 refuses to boot', {...BASE, VARNIR_MCP_HTTP: 'on', VARNIR_MCP_HTTP_TOKEN: TOKEN, VARNIR_MCP_HTTP_PORT: '0'}, 'VARNIR_MCP_HTTP_PORT');

// --- stdio opt-out ---
check('stdio can be turned off', loadConfig({...BASE, VARNIR_MCP_STDIO: 'off'}).mcpStdio === false);

// --- unscoped override ---
check('the unscoped-key override needs the exact phrase',
  loadConfig({...BASE, VARNIR_ALLOW_UNSCOPED_KEY: 'yes'}).allowUnscopedKey === false);
check('the exact unscoped-key phrase is accepted',
  loadConfig({...BASE, VARNIR_ALLOW_UNSCOPED_KEY: 'i-understand'}).allowUnscopedKey === true);

// --- prediction markets ---
check('the opt-in market tools are off by default', loadConfig(BASE).marketsOptInTools === false);
check('VARNIR_MARKETS_OPT_IN_TOOLS=on turns them on', loadConfig({...BASE, VARNIR_MARKETS_OPT_IN_TOOLS: 'on'}).marketsOptInTools === true);
check('any other value leaves them off', loadConfig({...BASE, VARNIR_MARKETS_OPT_IN_TOOLS: 'yes please'}).marketsOptInTools === false);
check('no default markets tenant unless set', loadConfig(BASE).marketsTenantId === null);
check('VARNIR_MARKETS_TENANT is read', loadConfig({...BASE, VARNIR_MARKETS_TENANT: 'b'.repeat(64)}).marketsTenantId === 'b'.repeat(64));
throwsConfigError('a VARNIR_MARKETS_TENANT that is not a tenant id is refused', {...BASE, VARNIR_MARKETS_TENANT: 'not-an-id'}, 'VARNIR_MARKETS_TENANT');

// --- redaction ---
const secret = 'aa'.repeat(32);
check('redact removes the secret', !redact(`key=${secret} rest`, [secret]).includes(secret));
check('redact leaves other text intact', redact(`key=${secret} rest`, [secret]).includes('rest'));
check('redact tolerates empty secrets', redact('hello', ['']) === 'hello');

if (failed > 0) { console.error(`\n${failed} config check(s) failed`); process.exit(1); }
console.log('\nAll config checks passed');
