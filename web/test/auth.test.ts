import assert from 'node:assert/strict';
import test from 'node:test';
import { authenticate, AuthError, validatePublicConfig, type PublicConfig } from '../src/auth.js';
import { SecurityMonitor, ServiceSecurityError } from '../src/security.js';
import { createDataKey, encode, passwordKeys, randomSalt } from '../src/crypto.js';

const config: PublicConfig = { configured: true, apiBaseUrl: 'https://budget-api.example.test' };
const accountId = encode(new Uint8Array(32).fill(1));
const secret = encode(new Uint8Array(32).fill(2));
const password = 'a long synthetic password';
const token = accountId + '.' + secret;
const expiresAt = () => new Date(Date.now() + 1_800_000).toISOString();
const passwordPolicy = { policyVersion: 2, passwordUnlock: true, archiveOnFailures: true };

function server() {
  const calls: { path: string; body: any; init?: RequestInit }[] = [];
  let salt = randomSalt(), wrappedKey: unknown, proof = '';
  const fetcher = (async (url, init) => {
    const path = new URL(String(url)).pathname.split('/').pop()!, body = init?.body ? JSON.parse(String(init.body)) : undefined; calls.push({ path, body, init });
    assert.equal(init?.credentials, 'omit'); assert.equal(init?.cache, 'no-store'); assert.equal(init?.redirect, 'error');
    assert.equal(new Headers(init?.headers).get('Authorization'), null);
    if (path === 'policy') { assert.equal(init?.method, 'GET'); assert.equal(body, undefined); return Response.json(passwordPolicy); }
    if (path === 'parameters') return Response.json({ accountId, salt, iterations: 600_000 });
    if (path === 'register') { salt = body.salt; wrappedKey = body.wrappedKey; proof = body.proof; }
    if (path === 'login' && body.proof !== proof) return Response.json({ code: 'AUTH_REQUIRED' }, { status: 401 });
    return Response.json({ accountId, salt, wrappedKey, token, expiresAt: expiresAt() });
  }) as typeof fetch;
  return { calls, fetcher };
}

test('public configuration only needs an HTTPS API origin, never Microsoft identity or client secrets', () => {
  assert.deepEqual(validatePublicConfig(config), config);
  assert.deepEqual(validatePublicConfig({ ...config, apiBaseUrl: 'http://localhost:7071' }), { configured: true, apiBaseUrl: 'http://localhost:7071' });
  for (const value of [null, {}, { ...config, configured: false }, { ...config, apiBaseUrl: 'http://api.example.test' }, { ...config, apiBaseUrl: 'https://user:password@api.example.test/' }, { ...config, apiBaseUrl: 'https://api.example.test/api' }, { ...config, apiBaseUrl: 'https://api.example.test/?secret=x' }, { ...config, apiBaseUrl: 'https://api.example.test/#secret' }]) assert.equal(validatePublicConfig(value), null);
});

test('account creation and another-device login unlock the same data key without transmitting a password or persisting credentials', async () => {
  const remote = server();
  const created = await authenticate(config, ' Test.User ', password, true, remote.fetcher);
  const loggedIn = await authenticate(config, 'test.user', password, false, remote.fetcher);
  assert.equal(created.accountId, accountId); assert.equal(loggedIn.accountId, accountId);
  assert.equal(created.dataKey.extractable, false); assert.equal(loggedIn.dataKey.extractable, false);
  assert.equal(created.accessToken, token);
  assert.deepEqual(remote.calls.map(c => c.path), ['parameters', 'register', 'policy', 'parameters', 'login', 'policy']);
  for (const { body } of remote.calls.filter(call => call.body)) { assert.equal(body.username, 'test.user'); assert.ok(!JSON.stringify(body).includes(password)); assert.ok(!('password' in body)); }
  assert.match(remote.calls[1].body.proof, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(Object.keys(created).sort(), ['accessToken', 'accountId', 'dataKey', 'expiresAt', 'passwordSalt']);
  assert.equal(created.passwordSalt, loggedIn.passwordSalt);
  assert.equal(created.passwordSalt, remote.calls[1].body.salt);
  assert.equal('proof' in created, false); assert.equal('password' in created, false); assert.equal('wrappingKey' in created, false);
  await assert.rejects(authenticate(config, 'test.user', password + 'wrong', false, remote.fetcher), (error: AuthError) => error.code === 'AUTH_REQUIRED');
});

test('invalid usernames, empty passwords, and overlong passwords are rejected before sending any request', async () => {
  let calls = 0; const fetcher = (async () => { calls++; throw new Error('unexpected'); }) as typeof fetch;
  for (const [username, pw] of [['ab', password], ['bad name', password], ['test-user', ''], ['test-user', 'x'.repeat(129)]]) await assert.rejects(authenticate(config, username, pw, false, fetcher));
  assert.equal(calls, 0);
});

test('registration keeps its password length policy while short sign-in entries reach the server as proofs', async () => {
  let calls = 0; const unavailable = (async () => { calls++; throw new Error('unexpected'); }) as typeof fetch;
  await assert.rejects(authenticate(config, 'test-user', '1234', true, unavailable), (error: AuthError) => error.code === 'INVALID_DATA');
  assert.equal(calls, 0);
  const remote = server(); await authenticate(config, 'test-user', password, true, remote.fetcher);
  const before = remote.calls.length;
  await assert.rejects(authenticate(config, 'test-user', 'x', false, remote.fetcher), (error: AuthError) => error.code === 'AUTH_REQUIRED');
  const attempted = remote.calls.slice(before);
  assert.deepEqual(attempted.map(call => call.path), ['parameters', 'login']);
  assert.deepEqual(Object.keys(attempted[1].body).sort(), ['proof', 'username']);
  assert.match(attempted[1].body.proof, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(attempted[1].body.proof, (await passwordKeys('x', remote.calls[1].body.salt)).proof);
});

test('authentication requires the password security policy before returning an account session', async () => {
  for (const policy of [null, {}, { ...passwordPolicy, policyVersion: 1 }, { ...passwordPolicy, passwordUnlock: false }, { ...passwordPolicy, archiveOnFailures: false }]) {
    const remote = server();
    const fetcher = (async (url, init) => String(url).endsWith('/api/security/policy') ? Response.json(policy) : remote.fetcher(url, init)) as typeof fetch;
    await assert.rejects(authenticate(config, 'test-user', password, true, fetcher), (error: AuthError) => error.code === 'SECURITY_UPDATE' && error.message === 'Security update in progress. Please try again shortly.');
    assert.deepEqual(remote.calls.map(call => call.path), ['parameters', 'register']);
  }
  for (const response of [new Response('Not found', { status: 404 }), new Response('not json')]) {
    const remote = server();
    const fetcher = (async (url, init) => String(url).endsWith('/api/security/policy') ? response : remote.fetcher(url, init)) as typeof fetch;
    await assert.rejects(authenticate(config, 'test-user', password, true, fetcher), (error: AuthError) => error.code === 'SECURITY_UPDATE' && error.message === 'Security update in progress. Please try again shortly.');
  }
});

test('archived login returns the administrator review message without sensitive server detail or policy access', async () => {
  const salt = randomSalt(), calls: string[] = [];
  const fetcher = (async url => {
    const path = new URL(String(url)).pathname; calls.push(path);
    return path.endsWith('/parameters') ? Response.json({ accountId, salt, iterations: 600_000 }) : Response.json({ code: 'ACCOUNT_ARCHIVED', debug: 'private account detail' }, { status: 423 });
  }) as typeof fetch;
  await assert.rejects(authenticate(config, 'test-user', 'x', false, fetcher), (error: AuthError) => error.code === 'ACCOUNT_ARCHIVED' && error.message === 'Account locked pending administrator review for security purposes.');
  assert.deepEqual(calls, ['/api/auth/parameters', '/api/auth/login']);
});

test('KDF downgrade, untrusted account metadata, and rate limits cannot create an authenticated session', async () => {
  for (const parameters of [{ accountId, salt: randomSalt(), iterations: 1 }, { accountId: 'wrong', salt: randomSalt(), iterations: 600_000 }, { accountId, salt: 'short', iterations: 600_000 }]) {
    let calls = 0;
    await assert.rejects(authenticate(config, 'test-user', password, false, (async () => { calls++; return Response.json(parameters); }) as typeof fetch));
    assert.equal(calls, 1);
  }
  await assert.rejects(authenticate(config, 'test-user', password, false, (async () => Response.json({ code: 'RATE_LIMITED', debug: 'sensitive error' }, { status: 429 })) as typeof fetch), (error: AuthError) => error.code === 'RATE_LIMITED' && !error.message.includes('sensitive'));
});

test('token replies must match the requested account, salt, expiry, and encrypted key schema', async () => {
  const salt = randomSalt(), keys = await passwordKeys(password, salt), { wrappedKey } = await createDataKey(keys.wrappingKey, accountId);
  const base = { accountId, salt, token, expiresAt: expiresAt(), wrappedKey };
  for (const response of [{ ...base, salt: randomSalt() }, { ...base, accountId: encode(new Uint8Array(32).fill(8)) }, { ...base, token: 'unbound-token' }, { ...base, expiresAt: new Date(Date.now() - 1).toISOString() }, { ...base, expiresAt: new Date(Date.now() + 7_200_000).toISOString() }, { ...base, wrappedKey: { ...wrappedKey, data: encode(new Uint8Array(16)) } }]) {
    await assert.rejects(authenticate(config, 'test-user', password, false, (async (url) => Response.json(String(url).endsWith('parameters') ? { accountId, salt, iterations: 600_000 } : response)) as typeof fetch));
  }
});


test('an in-flight account response cannot restore authentication after global lockdown', async () => {
  const remote = server(), monitor = new SecurityMonitor({});
  let release!: () => void, started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  let signal: AbortSignal | null | undefined;
  const fetcher = (async (url, init) => {
    const reply = await remote.fetcher(url, init);
    if (String(url).endsWith('register')) { signal = init?.signal; started(); await wait; }
    return reply;
  }) as typeof fetch;
  const authenticating = authenticate(config, 'synthetic-user', password, true, fetcher, monitor);
  await ready; monitor.reportFailure('SERVICE_LOCKED'); assert.equal(signal?.aborted, true); release();
  await assert.rejects(authenticating, (error: ServiceSecurityError) => error.code === 'SERVICE_LOCKED');
  assert.equal(monitor.snapshot().phase, 'locked');
});

test('backend global-denial responses are preserved and notify the shared monitor during login', async () => {
  const monitor = new SecurityMonitor({});
  await assert.rejects(authenticate(config, 'synthetic-user', password, false,
    (async () => Response.json({ code: 'SERVICE_LOCKED', debug: 'sensitive' }, { status: 503 })) as typeof fetch, monitor),
    (error: ServiceSecurityError) => error.code === 'SERVICE_LOCKED' && !error.message.includes('sensitive'));
  assert.equal(monitor.snapshot().phase, 'locked');
});

test('public status settings fail closed when required but missing or not an exact HTTPS endpoint', () => {
  for (const settings of [{ securityGateRequired: true }, { securityGateRequired: true, securityStatusUrl: 'http://security.test/api/service/status' },
      { securityGateRequired: true, securityStatusUrl: 'https://security.test/status' }, { securityStatusUrl: 'https://security.test/api/service/status' },
      { securityGateRequired: 'yes' }]) assert.equal(validatePublicConfig({ ...config, ...settings }), null);
  assert.equal(validatePublicConfig({ ...config, securityGateRequired: true, securityStatusUrl: 'https://security.test/api/service/status' })?.securityGateRequired, true);
});
