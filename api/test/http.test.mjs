import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { app, HttpRequest } from '@azure/functions';
import { ApiError } from '../dist/api/src/types.js';
import { AccountReviewService } from '../dist/api/src/account-security.js';
import { fixture, encrypted, unlockInput } from './helpers.mjs';

// Capture the deployed route boundaries without starting a host or database.
const handlers = new Map();
const registration = app.http;
app.http = (name, options) => handlers.set(name, options);
let createHandler;
try { ({ createHandler } = await import('../dist/api/src/functions.js')); }
finally { app.http = registration; }
const origin = 'https://budget.example.test';
process.env.APP_ORIGIN = origin;
function request(value = {}, options = {}) {
  return {
    method: options.method ?? 'POST',
    headers: new Headers({ origin, 'content-type': 'application/json', ...options.headers }),
    body: new Response(options.text ?? JSON.stringify(value)).body,
  };
}
const authenticated = (f, value, options = {}) => request(value, {
  ...options, headers: { authorization: 'Bearer ' + f.session.token, ...options.headers },
});

test('the bounded parser accepts the actual Azure HTTP request stream', async () => {
  const handle = createHandler(() => ({ authentication: { async parameters(input) { return input; } }, service: {} }));
  const input = new HttpRequest({ method: 'POST', url: origin + '/api/auth/parameters',
    headers: { origin, 'content-type': 'application/json' }, body: { string: '{"username":"synthetic-sdk"}' } });
  const response = await handle(input, 'parameters');
  assert.equal(response.status, 200);
  assert.deepEqual(response.jsonBody, { username: 'synthetic-sdk' });
});

test('all deployed account and financial routes reject missing identity before reading a body or opening database clients', async () => {
  assert.equal(handlers.size, 13);
  assert.ok(![...handlers.values()].some(value => value.route === 'account/pin'));
  const publicNames = ['authParameters', 'authRegister', 'authLogin'];
  for (const [name, { handler, route }] of handlers) {
    if (publicNames.includes(name) || route === 'security/policy' || route.startsWith('account-review/')) continue;
    for (const authorization of ['', 'Bearer malformed.token']) {
      let reads = 0;
      const input = request({}, { headers: { authorization, 'x-ms-client-principal-id': 'untrusted-owner' } });
      Object.defineProperty(input, 'body', { get() { reads++; throw new Error('Must not read this body.'); } });
      const response = await handler(input);
      assert.equal(response.status, 401, name);
      assert.deepEqual(response.jsonBody, { code: 'AUTH_REQUIRED' });
      assert.equal(reads, 0);
      assert.equal(response.headers['Cache-Control'], 'no-store, private');
      assert.equal(response.headers['X-Content-Type-Options'], 'nosniff');
    }
  }
});

test('cross-origin and missing-origin writes fail before reading credentials or resolving services', async () => {
  let resolves = 0;
  const handle = createHandler(() => { resolves++; throw new Error('Must remain unopened.'); });
  for (const received of ['https://attacker.example.test', 'null', '']) {
    const input = request({}, { headers: { origin: received } });
    Object.defineProperty(input, 'body', { get() { throw new Error('Must not read this body.'); } });
    const response = await handle(input, 'register');
    assert.equal(response.status, 403);
    assert.deepEqual(response.jsonBody, { code: 'ORIGIN_REJECTED' });
  }
  assert.equal(resolves, 0);
});

test('public login accepts only derived proofs and rejects password fields and oversized or malformed bodies', async () => {
  let calls = 0;
  const handle = createHandler(() => ({ authentication: { async login() { calls++; } }, service: {} }));
  for (const [input, status] of [
    [request({ username: 'synthetic', password: 'synthetic-secret' }), 400],
    [request({}, { text: 'null' }), 400],
    [request({}, { text: '[]' }), 400],
    [request({}, { text: '{invalid' }), 400],
    [request({}, { headers: { 'content-type': 'text/plain' } }), 400],
    [request({}, { headers: { 'content-type': 'application/json-invalid' } }), 400],
    [request({}, { headers: { 'content-length': '1025' } }), 413],
    [request({}, { text: ' '.repeat(1025) }), 413],
  ]) {
    const response = await handle(input, 'login');
    assert.equal(response.status, status);
    assert.deepEqual(response.jsonBody, { code: 'INVALID_DATA' });
  }
  assert.equal(calls, 0);
});

test('oversized streaming uploads are cancelled without reading their remaining chunks', async () => {
  let calls = 0;
  const handle = createHandler(() => ({ authentication: { async login() { calls++; return {}; } }, service: {} }));
  for (const headers of [{}, { 'content-length': '1' }]) {
    let reads = 0, cancelled = false;
    const input = request({}, { headers });
    input.body = new ReadableStream({
      pull(controller) {
        reads++;
        controller.enqueue(Buffer.alloc(600, ' '));
        if (reads > 10) throw new Error('Must reject before reading the full upload.');
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const response = await handle(input, 'login');
    assert.equal(response.status, 413);
    assert.deepEqual(response.jsonBody, { code: 'INVALID_DATA' });
    assert.equal(reads, 2);
    assert.equal(cancelled, true);
  }
  assert.equal(calls, 0);
});

test('body limits count UTF-8 bytes across chunks and accept the exact boundary', async () => {
  let calls = 0;
  const handle = createHandler(() => ({ authentication: { async parameters(input) { calls++; return input; } }, service: {} }));
  const bytes = Buffer.from(JSON.stringify({ username: 'é'.repeat(504) + 'a' }));
  assert.equal(bytes.length, 1024);
  const input = request({}, { headers: { 'content-type': 'Application/JSON; charset=utf-8' } });
  // Split a multibyte character across chunks; decode only after the bounded read.
  input.body = new ReadableStream({ start(controller) {
    controller.enqueue(bytes.subarray(0, 14));
    controller.enqueue(bytes.subarray(14));
    controller.close();
  } });
  assert.equal((await handle(input, 'parameters')).status, 200);
  assert.equal(calls, 1);
  const malformed = request();
  malformed.body = new Response(new Uint8Array([123, 34, 120, 34, 58, 34, 255, 34, 125])).body;
  assert.equal((await handle(malformed, 'parameters')).status, 400);
  assert.equal(calls, 1);
});

test('network rate-limit sources ignore caller prefixes and changing source ports', async () => {
  const sources = [];
  const handle = createHandler(() => ({ authentication: {
    async parameters(_input, source) { sources.push(source); return {}; },
  }, service: {} }));
  for (const value of ['untrusted-prefix, 192.0.2.8:10001', 'other-prefix, 192.0.2.8:65535', '[2001:db8::1]:4444', '[2001:DB8::1]:5555', 'not-an-address']) {
    assert.equal((await handle(request({ username: 'synthetic' }, { headers: { 'x-forwarded-for': value } }), 'parameters')).status, 200);
  }
  assert.deepEqual(sources, ['192.0.2.8', '192.0.2.8', '2001:db8::1', '2001:db8::1', 'unavailable']);
});

test('unexpected failures expose no SDK details, request fields, or credentials', async () => {
  const handle = createHandler(() => ({ authentication: { async parameters() { throw new Error('private-proof SDK endpoint detail'); } }, service: {} }));
  const response = await handle(request({ username: 'synthetic' }), 'parameters');
  assert.equal(response.status, 503);
  assert.deepEqual(response.jsonBody, { code: 'UNAVAILABLE' });
  assert.ok(!JSON.stringify(response).includes('private-proof'));
  const limited = createHandler(() => ({ authentication: { async parameters() { throw new ApiError(429, 'RATE_LIMITED'); } }, service: {} }));
  assert.equal((await limited(request({ username: 'synthetic' }), 'parameters')).headers['Retry-After'], '60');
});

test('setup and unlock accept only password proofs, with distinct attempt IDs and a trusted source', async () => {
  const calls = [], identity = { ownerId: 'synthetic-owner' };
  const handle = createHandler(() => ({
    authentication: { async authenticate() { return identity; } },
    service: {
      async setup(...args) { calls.push(['setup', ...args]); return {}; },
      async unlock(...args) { calls.push(['unlock', ...args]); return {}; },
    },
  }));
  const f = { session: { token: 'a'.repeat(43) + '.' + 'b'.repeat(43) } };
  const proof = 'c'.repeat(43), payload = encrypted();
  const setup = { proof, attemptId: randomUUID(), expectedEpoch: 1, startEmpty: true, payload };
  const unlock = { proof, attemptId: randomUUID() };
  for (const [route, value] of [['setup', setup], ['unlock', unlock]]) {
    assert.equal((await handle(authenticated(f, value, { headers: { 'x-forwarded-for': 'untrusted, 192.0.2.4:1234' } }), route)).status, 200);
  }
  assert.deepEqual(calls, [['setup', identity, setup, '192.0.2.4'], ['unlock', identity, unlock, '192.0.2.4']]);
  for (const [route, value] of [['setup', { ...setup, pin: '1234' }], ['unlock', { pin: '1234', attemptId: randomUUID() }]]) {
    const response = await handle(authenticated(f, value), route);
    assert.equal(response.status, 400);
    assert.deepEqual(response.jsonBody, { code: 'INVALID_DATA' });
  }
  assert.equal(calls.length, 2);
});

test('third wrong HTTP password archives credentials and ciphertext until operator review and a fresh password login', async () => {
  const f = await fixture(undefined, { setup: false });
  const handle = createHandler(() => ({ authentication: f.auth, service: f.service }));
  const payload = encrypted('Synthetic private income 2468.10');
  const setup = await handle(authenticated(f, { proof: f.credentials.proof, attemptId: randomUUID(), expectedEpoch: 1, startEmpty: true, payload }), 'setup');
  assert.equal(setup.status, 200);
  const unlocked = { 'x-budget-unlock': setup.jsonBody.unlockToken };
  const first = await handle(authenticated(f, {}, { method: 'GET', headers: unlocked }), 'budget');
  assert.equal(first.status, 200);
  assert.deepEqual(first.jsonBody.payload, payload);
  assert.ok(!JSON.stringify(first).includes('2468.10'));
  const invalidPlaintext = await handle(authenticated(f, { epoch: setup.jsonBody.epoch, revision: 0, ledger: { payroll: '2468.10' } }, { method: 'PUT', headers: unlocked }), 'budget');
  assert.equal(invalidPlaintext.status, 400);
  const before = await f.repository.read(f.identity.ownerId);
  for (let i = 0; i < 3; i++) {
    const wrong = await handle(authenticated(f, unlockInput()), 'unlock');
    assert.equal(wrong.status, i === 2 ? 423 : 401);
    assert.equal(wrong.jsonBody.code, i === 2 ? 'ACCOUNT_ARCHIVED' : 'INCORRECT_PASSWORD');
  }
  const archived = await f.repository.read(f.identity.ownerId);
  assert.equal(archived.access.state, 'archived');
  assert.deepEqual(archived.access.credentials, before.access.credentials);
  assert.deepEqual(archived.ledger, before.ledger);
  assert.deepEqual(archived.access.sessions, []);
  assert.deepEqual(archived.access.grants, []);
  assert.equal(archived.access.epoch, before.access.epoch);
  assert.equal(archived.access.revision, before.access.revision);
  for (const [route, input] of [['status', authenticated(f, {}, { method: 'GET' })], ['budget', authenticated(f, {}, { method: 'GET', headers: unlocked })],
    ['login', request({ username: f.credentials.username, proof: f.credentials.proof })]]) {
    const response = await handle(input, route);
    assert.equal(response.status, 423);
    assert.equal(response.jsonBody.code, 'ACCOUNT_ARCHIVED');
  }
  const review = new AccountReviewService(f.repository);
  const [record] = await review.list();
  await review.reopen({ accountId: record.accountId, archiveId: record.archiveId, expectedVersion: record.version, resolution: 'user-error' });
  assert.equal((await handle(authenticated(f, {}, { method: 'GET' }), 'status')).status, 401);
  const login = await handle(request({ username: f.credentials.username, proof: f.credentials.proof }), 'login');
  assert.equal(login.status, 200);
  const fresh = { session: login.jsonBody };
  const reopened = await handle(authenticated(fresh, unlockInput(f.credentials.proof)), 'unlock');
  assert.equal(reopened.status, 200);
  const restored = await handle(authenticated(fresh, {}, { method: 'GET', headers: { 'x-budget-unlock': reopened.jsonBody.unlockToken } }), 'budget');
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.jsonBody.payload, payload);
  assert.deepEqual((await f.repository.read(f.identity.ownerId)).ledger, before.ledger);
});
