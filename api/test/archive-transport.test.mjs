import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { archiveSignature, createAccountReviewHandler, deliverArchiveNotifications } from '../dist/api/src/archive-transport.js';
import { AccountReviewService } from '../dist/api/src/account-security.js';
import { ApiError } from '../dist/api/src/types.js';
import { fixture, unlockInput } from './helpers.mjs';

const NOW = Date.UTC(2026, 11, 1, 12);
const REVIEW_KEY = randomBytes(32).toString('base64url');
const EVENTS_KEY = randomBytes(32).toString('base64url');
const EVENTS_URL = 'https://happy-water-081843810.4.azurestaticapps.net/api/console/archive-events';
const environment = { ARCHIVE_REVIEW_KEY: REVIEW_KEY };
const eventEnvironment = { ARCHIVE_EVENTS_KEY: EVENTS_KEY, ADMIN_ARCHIVE_EVENTS_URL: EVENTS_URL };
const record = (changes = {}) => ({ accountId: randomBytes(32).toString('base64url'), archiveId: randomUUID(),
  archivedAt: new Date(NOW - 1000).toISOString(), status: 'archived', assessment: 'suspected-attack',
  signals: ['rapid-failures'], failedAttempts: 3, version: 4, ...changes });

// Keep the signing oracle independent of the production helper.
function signature(key, purpose, path, timestamp, body) {
  const digest = createHash('sha256').update(body).digest('base64url');
  return createHmac('sha256', Buffer.from(key, 'base64url'))
    .update([purpose, 'POST', path, timestamp, digest].join('\n')).digest('base64url');
}
function request({ operation = 'list', json = {}, bytes = Buffer.from(JSON.stringify(json)), timestamp = String(NOW),
  key = REVIEW_KEY, purpose = 'budget-archive-review.v1', path = `/api/account-review/${operation}`,
  method = 'POST', headers = {}, chunks = [bytes], body = true } = {}) {
  return { method, headers: new Headers({ 'content-type': 'application/json',
    'x-archive-timestamp': timestamp, 'x-archive-signature': signature(key, purpose, path, timestamp, bytes), ...headers }),
    body: body ? new ReadableStream({ start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    } }) : null };
}
function harness({ service = {}, gate, env = environment } = {}) {
  const calls = [];
  return { calls, handle: createAccountReviewHandler(() => {
    calls.push('resolve'); return { list: async () => { calls.push('list'); return []; },
      reopen: async input => { calls.push(['reopen', input]); return input; }, ...service };
  }, () => {
    calls.push('gate'); return gate ?? { check: async generation => { calls.push(['check', generation]); return 7; } };
  }, env, () => NOW) };
}
function assertError(response, status, code) {
  assert.equal(response.status, status);
  assert.deepEqual(response.jsonBody, { code });
  assert.equal(response.headers['Cache-Control'], 'no-store, private');
  assert.equal(response.headers['X-Content-Type-Options'], 'nosniff');
}

test('review signatures bind the key, purpose, method, fixed path, timestamp and exact raw bytes', () => {
  const bytes = Buffer.from(' { "synthetic": "é" }\n');
  const expected = signature(REVIEW_KEY, 'budget-archive-review.v1', '/api/account-review/list', String(NOW), bytes);
  assert.equal(archiveSignature(REVIEW_KEY, 'budget-archive-review.v1', '/api/account-review/list', String(NOW), bytes), expected);
  assert.notEqual(expected, signature(EVENTS_KEY, 'budget-archive-review.v1', '/api/account-review/list', String(NOW), bytes));
  assert.notEqual(expected, signature(REVIEW_KEY, 'budget-archive-event.v1', '/api/account-review/list', String(NOW), bytes));
  assert.notEqual(expected, signature(REVIEW_KEY, 'budget-archive-review.v1', '/api/account-review/reopen', String(NOW), bytes));
});

test('unsigned, incorrectly scoped, stale or noncanonical signatures cannot resolve security or account clients', async () => {
  const { handle, calls } = harness();
  const changed = request();
  changed.body = new Response(' {}').body;
  const valid = request().headers.get('x-archive-signature');
  for (const input of [
    request({ headers: { 'x-archive-signature': '' } }),
    request({ headers: { 'x-archive-timestamp': '' } }),
    request({ key: EVENTS_KEY }), request({ purpose: 'budget-archive-event.v1' }),
    request({ path: '/api/account-review/reopen' }), changed,
    request({ timestamp: String(NOW - 120001) }), request({ timestamp: String(NOW + 120001) }),
    request({ timestamp: `0${NOW}` }), request({ timestamp: String(NOW / 1000) }),
    request({ headers: { 'x-archive-signature': `${valid}=` } }),
    request({ headers: { authorization: `Bearer ${randomBytes(64).toString('base64url')}`,
      cookie: `synthetic=${randomBytes(32).toString('base64url')}`, 'x-archive-signature': '' } }),
  ]) assertError(await handle(input, 'list'), 401, 'ARCHIVE_AUTH_REQUIRED');
  assert.deepEqual(calls, []);
});

test('method, key configuration and signature freshness fail before the body is read', async () => {
  for (const [options, env, status, code] of [
    [{ method: 'GET' }, environment, 405, 'INVALID_DATA'],
    [{ timestamp: String(NOW - 120001) }, environment, 401, 'ARCHIVE_AUTH_REQUIRED'],
    [{}, {}, 503, 'ARCHIVE_REVIEW_UNAVAILABLE'],
    [{}, { ARCHIVE_REVIEW_KEY: 'not-a-canonical-key' }, 503, 'ARCHIVE_REVIEW_UNAVAILABLE'],
  ]) {
    const { handle, calls } = harness({ env });
    const input = request(options);
    Object.defineProperty(input, 'body', { get() { throw new Error('Body must remain unread.'); } });
    assertError(await handle(input, 'list'), status, code);
    assert.deepEqual(calls, []);
  }
});

test('fresh signed review requests use neither browser origin nor account login and recheck the gate before disclosure', async () => {
  for (const timestamp of [String(NOW - 120000), String(NOW), String(NOW + 120000)]) {
    const { handle, calls } = harness();
    const input = request({ timestamp, bytes: Buffer.from(' \n{}\t'), headers: { origin: 'https://unrelated.example.test' } });
    const response = await handle(input, 'list');
    assert.equal(response.status, 200);
    assert.deepEqual(response.jsonBody, { accounts: [] });
    assert.deepEqual(calls, ['gate', ['check', undefined], 'resolve', 'list', ['check', 7]]);
  }
  let checks = 0;
  const { handle } = harness({ gate: { async check() {
    if (++checks === 2) throw new ApiError(503, 'SECURITY_STATE_UNAVAILABLE'); return 7;
  } }, service: { list: async () => [record()] } });
  assertError(await handle(request(), 'list'), 503, 'SECURITY_STATE_UNAVAILABLE');
});

test('authenticated JSON is bounded and structurally validated before account resolution', async () => {
  const malformedUtf8 = Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125]);
  const { handle, calls } = harness();
  for (const [options, status] of [
    [{ bytes: Buffer.from('null') }, 400], [{ bytes: Buffer.from('[]') }, 400],
    [{ bytes: Buffer.from('{') }, 400], [{ bytes: malformedUtf8 }, 400],
    [{ json: { endpoint: 'https://private.example.test' } }, 400],
    [{ headers: { 'content-type': 'text/plain' } }, 400],
    [{ headers: { 'content-type': 'application/json; charset=iso-8859-1' } }, 400],
    [{ headers: { 'content-length': '4097' } }, 413],
    [{ headers: { 'content-length': '01' } }, 413],
    [{ headers: { 'content-length': '1' } }, 400],
    [{ bytes: Buffer.alloc(4097, 32) }, 413], [{ body: false }, 400],
  ]) assertError(await handle(request(options), 'list'), status, 'INVALID_DATA');
  assert.deepEqual(calls, []);
  const exact = Buffer.from('{}' + ' '.repeat(4094));
  assert.equal((await handle(request({ bytes: exact, headers: { 'content-length': '4096' },
    chunks: [exact.subarray(0, 1), exact.subarray(1, 4095), exact.subarray(4095)] }), 'list')).status, 200);
});

test('oversized streaming bodies are cancelled at the limit before any security or account client opens', async () => {
  const { handle, calls } = harness();
  let reads = 0, cancelled = false;
  const input = request();
  input.body = new ReadableStream({ pull(controller) { reads++; controller.enqueue(Buffer.alloc(2049)); },
    cancel() { cancelled = true; } }, { highWaterMark: 0 });
  assertError(await handle(input, 'list'), 413, 'INVALID_DATA');
  assert.equal(reads, 2);
  assert.equal(cancelled, true);
  assert.deepEqual(calls, []);
});

test('signed reopen requires exactly the metadata mutation fields and preserves sanitized errors', async () => {
  const account = record();
  const json = { accountId: account.accountId, archiveId: account.archiveId, expectedVersion: account.version, resolution: 'user-error' };
  const { handle, calls } = harness();
  assert.equal((await handle(request({ operation: 'reopen', json }), 'reopen')).status, 200);
  assert.deepEqual(calls[3], ['reopen', json]);
  for (const invalid of [{ ...json, password: randomBytes(32).toString('hex') },
    { accountId: json.accountId, archiveId: json.archiveId, resolution: json.resolution }]) {
    const other = harness();
    assertError(await other.handle(request({ operation: 'reopen', json: invalid }), 'reopen'), 400, 'INVALID_DATA');
    assert.deepEqual(other.calls, []);
  }
  for (const [error, status, code] of [
    [new ApiError(409, 'REVISION_CONFLICT'), 409, 'REVISION_CONFLICT'],
    [new Error('synthetic private database credential or endpoint'), 503, 'ARCHIVE_REVIEW_UNAVAILABLE'],
  ]) {
    const other = harness({ service: { reopen: async () => { throw error; } } });
    assertError(await other.handle(request({ operation: 'reopen', json }), 'reopen'), status, code);
  }
});

test('the signed list and reopen boundary exposes account metadata without credentials, source evidence or financial exports', async () => {
  const f = await fixture();
  for (let index = 0; index < 3; index++) {
    await assert.rejects(f.service.unlock(f.identity, unlockInput(), '192.0.2.22'), error => [401, 423].includes(error.status));
  }
  const review = new AccountReviewService(f.repository, () => NOW);
  const handle = createAccountReviewHandler(() => review, () => ({ check: async () => 1 }), environment, () => NOW);
  const listed = await handle(request(), 'list');
  assert.equal(listed.status, 200);
  assert.equal(listed.jsonBody.accounts.length, 1);
  const [archived] = listed.jsonBody.accounts;
  assert.deepEqual(Object.keys(archived).sort(), ['accountId', 'archiveId', 'archivedAt', 'assessment', 'failedAttempts', 'signals', 'status', 'version'].sort());
  const reopened = await handle(request({ operation: 'reopen', json: { accountId: archived.accountId, archiveId: archived.archiveId,
    expectedVersion: archived.version, resolution: 'security-reviewed' } }), 'reopen');
  assert.equal(reopened.status, 200);
  assert.equal(reopened.jsonBody.status, 'reopened');
  const serialized = JSON.stringify([listed, reopened]);
  for (const secret of [f.credentials.username, f.credentials.proof, f.credentials.salt, f.session.token,
    'credentials', 'wrappedKey', 'payload', 'sourceTags', '192.0.2.22', 'ledger']) assert.ok(!serialized.includes(secret), secret);
});

test('unconfigured or noncanonical notification targets never enumerate accounts or make outbound calls', async () => {
  let lists = 0, fetches = 0;
  const review = { list: async () => { lists++; return []; } };
  const fetcher = async () => { fetches++; throw new Error('Outbound calls prohibited.'); };
  for (const env of [{}, { ARCHIVE_EVENTS_KEY: EVENTS_KEY }, { ADMIN_ARCHIVE_EVENTS_URL: EVENTS_URL }]) {
    await deliverArchiveNotifications(review, env, fetcher, () => NOW);
  }
  for (const url of ['http://happy-water-081843810.4.azurestaticapps.net/api/console/archive-events',
    `${EVENTS_URL}/`, `${EVENTS_URL}?redirect=synthetic`, 'https://attacker.example.test/api/console/archive-events']) {
    await assert.rejects(deliverArchiveNotifications(review, { ...eventEnvironment, ADMIN_ARCHIVE_EVENTS_URL: url }, fetcher, () => NOW),
      error => error.status === 503 && error.code === 'ARCHIVE_REVIEW_UNAVAILABLE');
  }
  assert.equal(lists, 0);
  assert.equal(fetches, 0);
});

test('notification delivery signs only metadata to the fixed target and limits each pass to ten pending records', async () => {
  const records = Array.from({ length: 12 }, () => record());
  const acknowledgements = [], calls = [];
  const review = { list: async pendingOnly => { assert.equal(pendingOnly, true); return records; },
    markArchiveNotified: async (...args) => { acknowledgements.push(args); return true; } };
  await deliverArchiveNotifications(review, eventEnvironment, async (url, init) => {
    calls.push(url);
    const body = Buffer.from(init.body);
    assert.equal(url, EVENTS_URL);
    assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.headers['X-Archive-Timestamp'], String(NOW));
    assert.equal(init.headers['X-Archive-Signature'], signature(EVENTS_KEY, 'budget-archive-event.v1', '/api/console/archive-events', String(NOW), body));
    assert.deepEqual(JSON.parse(body), records[calls.length - 1]);
    return new Response('{"accepted":true,"duplicate":false}');
  }, () => NOW);
  assert.equal(calls.length, 10);
  assert.deepEqual(acknowledgements, records.slice(0, 10).map(value => [value.accountId, value.archiveId, value.status]));
});

test('failed or ambiguous acknowledgements retain durable pending state across timer invocations', async () => {
  const account = record();
  let pending = true, deliveries = 0, marks = 0;
  const review = { list: async onlyPending => { assert.equal(onlyPending, true); return pending ? [account] : []; },
    markArchiveNotified: async (...args) => { marks++; assert.deepEqual(args, [account.accountId, account.archiveId, account.status]); pending = false; return true; } };
  const responses = [
    () => { throw new Error('synthetic provider failure'); },
    () => new Response('{"accepted":true}', { status: 503 }),
    () => new Response('{"accepted":true}', { status: 302 }),
    () => new Response('not-json'), () => new Response('null'), () => new Response('{}'),
    () => new Response('{"accepted":false}'), () => new Response('{"accepted":"true"}'),
  ];
  for (const response of responses) {
    await deliverArchiveNotifications(review, eventEnvironment, async () => { deliveries++; return response(); }, () => NOW);
    assert.equal(pending, true);
    assert.equal(marks, 0);
  }
  await deliverArchiveNotifications(review, eventEnvironment, async () => { deliveries++; return new Response('{"accepted":true,"duplicate":true}'); }, () => NOW);
  assert.equal(pending, false);
  assert.equal(marks, 1);
  await deliverArchiveNotifications(review, eventEnvironment, async () => { throw new Error('Already acknowledged records must not be sent.'); }, () => NOW);
  assert.equal(deliveries, responses.length + 1);
});
