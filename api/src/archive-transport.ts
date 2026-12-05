import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { HttpRequest, HttpResponseInit } from '@azure/functions';
import { ApiError, type ArchiveAccountRecord } from './types.js';
import type { AccountReviewService } from './account-security.js';
import type { SecurityGate } from '../../shared/security.js';

const EVENTS_URL = 'https://happy-water-081843810.4.azurestaticapps.net/api/console/archive-events';
const HEADERS = { 'Cache-Control': 'no-store, private', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' };
function key(value: string | undefined): Buffer {
  if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value) || Buffer.from(value, 'base64url').toString('base64url') !== value) {
    throw new ApiError(503, 'ARCHIVE_REVIEW_UNAVAILABLE');
  }
  return Buffer.from(value, 'base64url');
}
export function archiveSignature(secret: string, purpose: string, path: string, timestamp: string, body: Uint8Array): string {
  const digest = createHash('sha256').update(body).digest('base64url');
  return createHmac('sha256', key(secret)).update(`${purpose}\nPOST\n${path}\n${timestamp}\n${digest}`).digest('base64url');
}
async function rawBody(request: HttpRequest): Promise<Buffer> {
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^(0|[1-9][0-9]*)$/.test(declared) || Number(declared) > 4096)) throw new ApiError(413, 'INVALID_DATA');
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? '')) throw new ApiError(400, 'INVALID_DATA');
  const reader = request.body?.getReader();
  if (!reader) throw new ApiError(400, 'INVALID_DATA');
  const parts: Uint8Array[] = []; let length = 0;
  try {
    while (true) {
      const next = await reader.read(); if (next.done) break;
      if (!(next.value instanceof Uint8Array) || (length += next.value.byteLength) > 4096) throw new ApiError(413, 'INVALID_DATA');
      parts.push(next.value);
    }
    if (declared !== null && Number(declared) !== length) throw new ApiError(400, 'INVALID_DATA');
    return Buffer.concat(parts, length);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/** Server-to-server metadata/review only. Browser cookies and bearer logins never authorize this boundary. */
export function createAccountReviewHandler(resolve: () => AccountReviewService, resolveGate: () => SecurityGate,
  environment: NodeJS.ProcessEnv = process.env, now: () => number = Date.now) {
  return async (request: HttpRequest, operation: 'list' | 'reopen'): Promise<HttpResponseInit> => {
    try {
      if (request.method !== 'POST') throw new ApiError(405, 'INVALID_DATA');
      key(environment.ARCHIVE_REVIEW_KEY);
      const timestamp = request.headers.get('x-archive-timestamp') ?? '';
      const signature = request.headers.get('x-archive-signature') ?? '';
      if (!/^\d{13}$/.test(timestamp) || Math.abs(now() - Number(timestamp)) > 120_000 ||
          !/^[A-Za-z0-9_-]{43}$/.test(signature) || Buffer.from(signature, 'base64url').toString('base64url') !== signature) {
        throw new ApiError(401, 'ARCHIVE_AUTH_REQUIRED');
      }
      const bytes = await rawBody(request);
      const expected = archiveSignature(environment.ARCHIVE_REVIEW_KEY!, 'budget-archive-review.v1', `/api/account-review/${operation}`, timestamp, bytes);
      if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature))) throw new ApiError(401, 'ARCHIVE_AUTH_REQUIRED');
      let value: Record<string, unknown>;
      try {
        value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid JSON');
      } catch { throw new ApiError(400, 'INVALID_DATA'); }
      const allowed = operation === 'list' ? [] : ['accountId', 'archiveId', 'expectedVersion', 'resolution'];
      if (Object.keys(value).length !== allowed.length || allowed.some(field => !Object.hasOwn(value, field))) throw new ApiError(400, 'INVALID_DATA');
      const gate = resolveGate(), generation = await gate.check();
      const service = resolve();
      const result = operation === 'list' ? { accounts: await service.list() } : await service.reopen(value);
      await gate.check(generation);
      return { status: 200, headers: HEADERS, jsonBody: result };
    } catch (error) {
      const safe = error instanceof ApiError ? error : new ApiError(503, 'ARCHIVE_REVIEW_UNAVAILABLE');
      return { status: safe.status, headers: HEADERS, jsonBody: { code: safe.code } };
    }
  };
}

/** Durable pending markers live beside access metadata, never in a financial export or browser. */
export async function deliverArchiveNotifications(review: AccountReviewService, environment: NodeJS.ProcessEnv = process.env,
  fetcher: typeof fetch = fetch, now: () => number = Date.now): Promise<void> {
  if (!environment.ARCHIVE_EVENTS_KEY || !environment.ADMIN_ARCHIVE_EVENTS_URL) return;
  key(environment.ARCHIVE_EVENTS_KEY);
  if (environment.ADMIN_ARCHIVE_EVENTS_URL !== EVENTS_URL) throw new ApiError(503, 'ARCHIVE_REVIEW_UNAVAILABLE');
  const records = (await review.list(true)).slice(0, 10);
  // A failed delivery never clears its pending marker. The next timer retries
  // the same archive ID/status; the receiver persists and deduplicates it.
  for (const record of records) {
    try {
      const body = Buffer.from(JSON.stringify(record satisfies ArchiveAccountRecord));
      const timestamp = String(now());
      const signature = archiveSignature(environment.ARCHIVE_EVENTS_KEY, 'budget-archive-event.v1', '/api/console/archive-events', timestamp, body);
      const response = await fetcher(EVENTS_URL, { method: 'POST', body, credentials: 'omit', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.timeout(5000), headers: { 'Content-Type': 'application/json', 'X-Archive-Timestamp': timestamp, 'X-Archive-Signature': signature } });
      let acknowledgement: unknown;
      try { acknowledgement = await response.json(); } catch { acknowledgement = null; }
      if (!response.ok || !acknowledgement || typeof acknowledgement !== 'object' || !('accepted' in acknowledgement) || acknowledgement.accepted !== true) continue;
      await review.markArchiveNotified(record.accountId, record.archiveId, record.status);
    } catch { /* Keep pending; never print account metadata, keys, endpoints or diagnostics. */ }
  }
}
