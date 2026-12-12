#!/usr/bin/env node
import {VarnirClient, onWirePublicKey} from '@varnir/chain-client';
import type {VarnirNetwork} from '@varnir/chain-client';
import {loadConfig, ConfigError} from './config.js';
import {log, registerSecret} from './log.js';
import {classifyKey} from './guard.js';
import {buildTools, buildServerInstructions} from './tools.js';
import {serveStdio} from './mcp-stdio.js';
import {serveMcpHttp} from './mcp-http.js';
import {createRestApp} from './rest.js';

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  registerSecret(config.privateKeyHex);

  const client = new VarnirClient({
    privateKeyHex: config.privateKeyHex,
    identity: config.identity,
    network: config.network as VarnirNetwork,
  });

  // The UNTAGGED on-wire form, which is what meta.authorities[].public holds
  // and therefore what listLedgerKeys() reports. publicKeyForPrivateKey()
  // would tag a PQ key as 'falcon-512:<pk>' and never match. See key-match.ts.
  const publicKeyHex = onWirePublicKey(config.privateKeyHex).publicKey;

  // The unscoped-key guard. See guard.ts for why this exists.
  let mode: ReturnType<typeof classifyKey>;
  try {
    mode = classifyKey(await client.listLedgerKeys(), publicKeyHex, config.allowUnscopedKey);
  } catch (e) {
    log.error(`Could not read this identity's keys from the ledger, so the key behind VARNIR_PRIVATE_KEY could not be checked: ${(e as Error).message}`);
    process.exit(1);
  }

  if (mode.mode === 'refuse') {
    log.error(mode.reason);
    process.exit(1);
  }
  if (mode.mode === 'read-only') log.warn(mode.reason);
  else log.info(mode.reason);

  const toolCtx = {
    client, identity: config.identity, network: config.network, publicKeyHex, mode: mode.mode, reason: mode.reason,
    allowUnscopedKey: config.allowUnscopedKey, marketsOptInTools: config.marketsOptInTools, payInvoiceTool: config.payInvoiceTool, marketsTenantId: config.marketsTenantId,
    maxProviderFeeBps: config.maxProviderFeeBps,
  };
  const tools = buildTools(toolCtx);
  const instructions = buildServerInstructions(toolCtx);
  log.info(`Varnir agent server ready: identity ${config.identity} on ${config.network}, ${tools.length} tools, mode ${mode.mode}.`);

  if (config.restApi.enabled) {
    const {host, port, remote, writes} = config.restApi;
    if (remote) {
      log.warn(`The REST API is bound to ${host}:${port}, which is REACHABLE FROM THE NETWORK. Anyone who can reach it and holds the token can move funds within this key's policy.`);
    }
    const restServer = createRestApp({client, config, mode: mode.mode}).listen(port, host, () => {
      log.info(`REST SecureAPI listening on ${host}:${port} (writes ${writes ? 'ENABLED' : 'disabled'}).`);
    });
    restServer.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        log.error(`REST API bind failed on ${host}:${port}: address already in use (another process may be listening on that port).`);
      } else {
        log.error(`REST API bind failed on ${host}:${port}: ${err.message}`);
      }
      process.exit(1);
    });
  }

  if (config.mcpHttp.enabled) {
    const {host, port, remote} = config.mcpHttp;
    if (remote) {
      log.warn(`The MCP HTTP server is bound to ${host}:${port}, which is REACHABLE FROM THE NETWORK. Anyone who can reach it and holds the token can move funds within this key's policy.`);
    }
    await serveMcpHttp(tools, {port, host, token: config.mcpHttp.token, instructions});
  }

  // stdio last and never awaited alongside a log line: from here stdout is the
  // protocol channel.
  if (config.mcpStdio) await serveStdio(tools, instructions);
}

main().catch((e: unknown) => {
  if (e instanceof ConfigError) {
    log.error(e.message);
    process.exit(1);
  }
  log.error(`Fatal: ${(e as Error).message}`);
  process.exit(1);
});
