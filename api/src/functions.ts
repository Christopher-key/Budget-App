import { isIP } from 'node:net';
import { app, type HttpRequest, type HttpResponseInit } from '@azure/functions';
import { UNLOCK_HEADER } from '../../shared/contracts.js';
import type { SecurityGate } from '../../shared/security.js';
import { BlobControlStore, BlobSecurityGate, LockdownController, controlBlobUrl, productionSecurityGate, stopBudgetApi, budgetResourceId } from './lockdown.js';
import { alertConfig, alertVerifier, verifiedAlert, type AlertConfig } from './alerts.js';
import { AuthenticationService, authenticationConfig } from './auth.js';
import { productionRepository } from './repository.js';
import { BudgetService } from './service.js';
import { AccountReviewService } from './account-security.js';
import { createAccountReviewHandler, deliverArchiveNotifications } from './archive-transport.js';
import { ApiError, type Repository } from './types.js';

const MAX_BODY = 1_600_000;
const headers = {
  'Cache-Control': 'no-store, private', Pragma: 'no-cache',
  'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff', Vary: 'Origin',
};
let repository: Repository | undefined;
let service: BudgetService | undefined;
let authentication: AuthenticationService | undefined;
let gate: SecurityGate | undefined;
function budgetGate() {
  try { return gate ??= productionSecurityGate(); }
  catch { throw new ApiError(503, 'SECURITY_STATE_UNAVAILABLE'); }
}
function services() {
  repository ??= productionRepository();
  service ??= new BudgetService(repository);
  authentication ??= new AuthenticationService(repository, authenticationConfig());
  return { service, authentication };
}
function reviewService() {
  repository ??= productionRepository();
  return new AccountReviewService(repository);
}
function requireOrigin(request: HttpRequest) {
  const origin = request.headers.get('origin'), configured = process.env.APP_ORIGIN;
  if (!configured) throw new ApiError(503, 'UNAVAILABLE');
  const url = new URL(configured);
  const local = process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.origin !== configured || (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) throw new ApiError(503, 'UNAVAILABLE');
  if ((origin !== null && origin !== configured) || (request.method !== 'GET' && origin !== configured)) throw new ApiError(403, 'ORIGIN_REJECTED');
}
async function body(request: HttpRequest, allowed: string[], max = MAX_BODY): Promise<Record<string, unknown>> {
  if ((request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase() !== 'application/json') throw new ApiError(400, 'INVALID_DATA');
  const length = Number(request.headers.get('content-length') ?? 0);
  if (!Number.isFinite(length) || length < 0 || length > max) throw new ApiError(413, 'INVALID_DATA');
  const reader = request.body?.getReader();
  if (!reader) throw new ApiError(400, 'INVALID_DATA');
  // Bound allocation even when Content-Length is absent or incorrect. Never
  // collect a complete oversized body (or an unbounded list of tiny chunks).
  const bytes = Buffer.alloc(max);
  let size = 0, complete = false, text: string;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) { complete = true; break; }
      if (!(value instanceof Uint8Array)) throw new ApiError(400, 'INVALID_DATA');
      if (value.byteLength > max - size) throw new ApiError(413, 'INVALID_DATA');
      bytes.set(value, size); size += value.byteLength;
    }
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  } catch (error) {
    throw error instanceof ApiError ? error : new ApiError(400, 'INVALID_DATA');
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  let result: unknown;
  try { result = JSON.parse(text); } catch { throw new ApiError(400, 'INVALID_DATA'); }
  if (!result || typeof result !== 'object' || Array.isArray(result)
      || Object.keys(result).some(key => !allowed.includes(key))) throw new ApiError(400, 'INVALID_DATA');
  return result as Record<string, unknown>;
}
// Azure's hosting front-end appends the connection source. Never retain raw IPs.
// Missing/untrusted host metadata deliberately shares a restrictive fallback bucket.
function source(request: HttpRequest): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (!forwarded || forwarded.length > 2048) return 'unavailable';
  const last = forwarded.split(',').at(-1)?.trim() ?? '';
  if (isIP(last)) return last.toLowerCase();
  const ipv4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(last)?.[1];
  if (ipv4 && isIP(ipv4) === 4) return ipv4;
  const ipv6 = /^\[([0-9a-fA-F:]+)\](?::\d{1,5})?$/.exec(last)?.[1];
  return ipv6 && isIP(ipv6) === 6 ? ipv6.toLowerCase() : 'unavailable';
}

export type Route = 'parameters' | 'register' | 'login' | 'logout' | 'status' | 'setup' | 'unlock' | 'lock' | 'pin' | 'erase' | 'budget';
export function createHandler(resolve: () => { authentication: AuthenticationService; service: BudgetService } = services,
  resolveGate: () => SecurityGate = budgetGate) {
 return async function handle(request: HttpRequest, route: Route): Promise<HttpResponseInit> {
  try {
    requireOrigin(request);
    const security = resolveGate(), securityGeneration = await security.check();
    const publicRoute = ['parameters', 'register', 'login'].includes(route);
    // Reject malformed/missing credentials before opening database clients or bodies.
    if (!publicRoute && !/^Bearer [A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(request.headers.get('authorization') ?? '')) {
      throw new ApiError(401, 'AUTH_REQUIRED');
    }
    const { authentication, service } = resolve();
    let value: unknown;
    if (publicRoute) {
      switch (route) {
      case 'parameters': value = await authentication.parameters(await body(request, ['username'], 1024), source(request)); break;
      case 'register': value = await authentication.register(await body(request, ['username', 'proof', 'salt', 'wrappedKey'], 2048), source(request), securityGeneration); break;
      case 'login': value = await authentication.login(await body(request, ['username', 'proof'], 1024), source(request), securityGeneration); break;
      }
    } else {
      const identity = await authentication.authenticate(request.headers, securityGeneration), token = request.headers.get(UNLOCK_HEADER) ?? undefined;
      switch (route) {
      case 'logout': await body(request, [], 1024); await authentication.logout(identity); value = { signedOut: true }; break;
      case 'status': value = await service.status(identity); break;
      case 'setup': value = await service.setup(identity, await body(request, ['proof', 'attemptId', 'expectedEpoch', 'startEmpty', 'payload']), source(request)); break;
      case 'unlock': value = await service.unlock(identity, await body(request, ['proof', 'attemptId'], 1024), source(request)); break;
      case 'lock': await body(request, [], 1024); await service.lock(identity, token); value = { locked: true }; break;
      case 'pin': throw new ApiError(404, 'NOT_FOUND');
      case 'erase': value = await service.erase(identity, token, (await body(request, ['epoch'], 1024)).epoch); break;
      case 'budget': value = request.method === 'GET' ? await service.budget(identity, token)
        : await service.save(identity, token, await body(request, ['epoch', 'revision', 'payload'])); break;
      }
    }
    // A late lock suppresses response disclosure; already-admitted writes may finish.
    await security.check(securityGeneration);
    return { status: 200, headers, jsonBody: value };
  } catch (error) {
    // Never log request bodies, usernames, proofs, PINs, tokens, ciphertext or SDK diagnostics.
    const safe = error instanceof ApiError ? error : new ApiError(503, 'UNAVAILABLE');
    return { status: safe.status, headers: { ...headers, ...(safe.status === 429 ? { 'Retry-After': '60' } : {}) },
      jsonBody: { code: safe.code, ...(safe.epoch !== undefined ? { epoch: safe.epoch } : {}) } };
  }
}
}
export function createPolicyHandler(resolveGate: () => SecurityGate = budgetGate) {
  return async (request: HttpRequest): Promise<HttpResponseInit> => {
    try {
      requireOrigin(request);
      await resolveGate().check();
      return { status: 200, headers, jsonBody: { policyVersion: 2, passwordUnlock: true, archiveOnFailures: true } };
    } catch (error) {
      const safe = error instanceof ApiError ? error : new ApiError(503, 'UNAVAILABLE');
      return { status: safe.status, headers, jsonBody: { code: safe.code } };
    }
  };
}
export interface ControllerServices {
  gate: SecurityGate;
  controller: LockdownController;
  alertConfig: () => AlertConfig;
  verify: (authorization: string | null) => Promise<void>;
}
let controllerServices: ControllerServices | undefined;
function securityServices(): ControllerServices {
  if (controllerServices) return controllerServices;
  const store = new BlobControlStore(controlBlobUrl(process.env.LOCKDOWN_BLOB_URL));
  // Alert configuration is optional: status works before automation is configured.
  let config: AlertConfig | undefined;
  let verify: ReturnType<typeof alertVerifier> | undefined;
  return controllerServices = { gate: new BlobSecurityGate(store),
    controller: new LockdownController(store, stopBudgetApi(budgetResourceId(process.env.BUDGET_FUNCTION_RESOURCE_ID))),
    alertConfig: () => config ??= alertConfig(),
    verify: authorization => { config ??= alertConfig(); verify ??= alertVerifier(config); return verify(authorization); },
  };
}
export function createControllerHandler(resolve: () => ControllerServices = securityServices) {
  return async (request: HttpRequest, route: 'status' | 'alerts'): Promise<HttpResponseInit> => {
    try {
      if (route === 'status') {
        requireOrigin(request);
        const state = await resolve().gate.status();
        return { status: state.state === 'unavailable' ? 503 : 200, headers, jsonBody: state };
      }
      const services = resolve();
      await services.verify(request.headers.get('authorization'));
      const config = services.alertConfig();
      const value = await body(request, ['schemaId', 'data'], 65_536);
      const alert = verifiedAlert(value, config);
      return { status: 200, headers, jsonBody: await services.controller.trigger(alert.id, alert.firedAt) };
    } catch (error) {
      if (route === 'status') return { status: 503, headers, jsonBody: { schemaVersion: 1, state: 'unavailable', generation: 0 } };
      const safe = error instanceof ApiError ? error : new ApiError(503, 'SECURITY_STATE_UNAVAILABLE');
      return { status: safe.status, headers, jsonBody: { code: safe.code } };
    }
  };
}
export function registerRoutes(role = process.env.SERVICE_ROLE, http = app.http.bind(app)) {
 if (role === 'security-controller') {
  const handle = createControllerHandler();
  http('publicServiceStatus', { route: 'service/status', methods: ['GET'], authLevel: 'anonymous', handler: request => handle(request, 'status') });
  http('securityAlertTrigger', { route: 'security/alerts', methods: ['POST'], authLevel: 'anonymous', handler: request => handle(request, 'alerts') });
  return;
 }
 if (role !== undefined && role !== 'budget-api') throw new Error('Invalid service role');
 const handle = createHandler();
 for (const [name, route, methods, operation] of [
  ['authParameters', 'auth/parameters', ['POST'], 'parameters'],
  ['authRegister', 'auth/register', ['POST'], 'register'],
  ['authLogin', 'auth/login', ['POST'], 'login'],
  ['authLogout', 'auth/logout', ['POST'], 'logout'],
  ['accountStatus', 'account/status', ['GET'], 'status'],
  ['accountSetup', 'account/setup', ['POST'], 'setup'],
  ['accountUnlock', 'account/unlock', ['POST'], 'unlock'],
  ['accountLock', 'account/lock', ['POST'], 'lock'],
  ['accountErase', 'account', ['DELETE'], 'erase'],
  ['budgetData', 'budget', ['GET', 'PUT'], 'budget'],
] as const) {
  http(name, { route, methods: [...methods], authLevel: 'anonymous', handler: request => handle(request, operation) });
}
 const policy = createPolicyHandler(), review = createAccountReviewHandler(reviewService, budgetGate);
 http('securityPolicy', { route: 'security/policy', methods: ['GET'], authLevel: 'anonymous', handler: policy });
 http('accountReviewList', { route: 'account-review/list', methods: ['POST'], authLevel: 'anonymous', handler: request => review(request, 'list') });
 http('accountReviewReopen', { route: 'account-review/reopen', methods: ['POST'], authLevel: 'anonymous', handler: request => review(request, 'reopen') });
}
// Let the bounded reader stop uploads before the worker buffers a whole body.
// Requires the supported Azure Functions v4 host (4.28 or later).
app.setup({ enableHttpStream: true });
registerRoutes();
if (process.env.SERVICE_ROLE === undefined || process.env.SERVICE_ROLE === 'budget-api') {
  app.timer('accountArchiveNotifications', { schedule: '0 * * * * *', runOnStartup: false,
    handler: async () => {
      // The pre-configuration deployment must not query account metadata.
      if (!process.env.ARCHIVE_EVENTS_KEY || !process.env.ADMIN_ARCHIVE_EVENTS_URL) return;
      await deliverArchiveNotifications(reviewService());
    } });
}
