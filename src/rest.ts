import express from 'express';
import type {VarnirClient} from '@varnir/chain-client';
import type {ServerConfig} from './config.js';
import type {GuardMode} from './guard.js';
import {tokenMatches} from './bearer.js';
import {toToolFailure, httpStatusFor, classifyBodyError} from './tool-error.js';
import {REST_METHODS} from './rest-methods.js';
import {log} from './log.js';

/**
 * The SecureAPI: the TypeScript SDK's methods mapped to HTTP, for integrating
 * software that can only call HTTP endpoints. This is the surface that can move
 * money, so its gates are all here and all tested: off unless enabled, a
 * mandatory bearer token, and writes behind their own flag on top of the
 * boot-time key guard.
 */
export function createRestApp(deps: {client: VarnirClient; config: ServerConfig; mode: GuardMode}): express.Express {
  const {client, config, mode} = deps;
  if (!config.restApi.enabled) throw new Error('createRestApp called while the REST API is disabled.');
  const {token, writes} = config.restApi;
  // Opt-in methods are absent, not refused, unless VARNIR_MARKETS_OPT_IN_TOOLS is on: a 404 and no /v1/methods row.
  const served = REST_METHODS.filter(m => !m.optIn || config.marketsOptInTools);
  const methods = new Map(served.map(m => [m.name, m]));

  const app = express();

  // Unauthenticated liveness. Deliberately carries no identity and no key data.
  app.get('/v1/health', (_req, res) => {
    res.json({ok: true, readOnly: mode !== 'writes', writesEnabled: writes});
  });

  const authorise: express.RequestHandler = (req, res, next) => {
    const header = req.header('authorization') ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!presented || !tokenMatches(presented, token)) {
      res.status(401).json({error: {code: 'UNAUTHORIZED', message: 'A valid bearer token is required.'}});
      return;
    }
    next();
  };

  // I5: auth runs BEFORE the body parser on every route that takes one, so an
  // unauthenticated caller can never reach express.json() at all - a bad body
  // from an authenticated caller still only ever gets the structured error
  // handler below, never express's default handler (which echoes err.stack
  // whenever NODE_ENV isn't 'production' - nothing here sets it).
  const jsonBody = express.json({limit: '1mb'});

  app.get('/v1/methods', authorise, (_req, res) => {
    res.json({methods: served.map(m => ({name: m.name, write: m.write}))});
  });

  app.post('/v1/:method', authorise, jsonBody, async (req, res) => {
    const methodName = req.params.method ?? '';
    const method = methods.get(methodName);
    if (!method) {
      res.status(404).json({error: {code: 'NOT_FOUND', message: `No such method: ${methodName}. GET /v1/methods lists what is callable.`}});
      return;
    }
    if (method.write && !writes) {
      res.status(403).json({error: {code: 'WRITES_DISABLED', message: 'Write methods are disabled. Set VARNIR_HTTP_API_WRITES=on to enable them.'}});
      return;
    }
    if (method.write && mode !== 'writes') {
      res.status(403).json({error: {code: 'READ_ONLY', message: 'This server is running read-only because of its key; see the server logs. Nothing was attempted.'}});
      return;
    }
    try {
      res.json({result: await method.call(client, (req.body ?? {}) as Record<string, unknown>, {maxProviderFeeBps: config.maxProviderFeeBps})});
    } catch (e) {
      const failure = toToolFailure(e, method.write);
      log.warn(`REST ${method.name} failed: ${failure.code}`);
      res.status(httpStatusFor(failure.code)).json({error: failure});
    }
  });

  // Structured JSON errors, never express's default handler - a malformed
  // body throws inside express.json() and would otherwise reach the default
  // final handler, which echoes err.stack (absolute paths, the operator's
  // username, express internals) whenever NODE_ENV isn't 'production'. Must
  // be declared after the routes/middleware it protects.
  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    // Once a response has started, express's contract is to delegate to the
    // default handler rather than write again - calling res.status() after
    // headers are sent throws and drops the socket opaquely.
    if (res.headersSent) { next(err); return; }
    const {status, code, message} = classifyBodyError(err);
    res.status(status).json({error: {code, message}});
  });

  return app;
}
