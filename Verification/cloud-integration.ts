// Synthetic cross-layer checks only. Never put a real account or budget here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { AuthenticationService } from '../api/src/auth.js';
import { BudgetService } from '../api/src/service.js';
import { MemoryRepository } from '../api/src/repository.js';
import { createHandler, createPolicyHandler, type Route } from '../api/src/functions.js';
import { AccountReviewService } from '../api/src/account-security.js';
import { authenticate, AuthError } from '../web/src/auth.js';
import { BudgetApi, BudgetSession } from '../web/src/api.js';
import type { SecurityGate } from '../shared/security.js';
import { ApiError } from '../api/src/types.js';
import { SecurityMonitor } from '../web/src/security.js';
import { saveFixedPayment, setFixedPaymentBudget, recordFixedPaymentExpense } from '../shared/fixed-payments.js';
import { monthId } from '../shared/model.js';
import { addExpenseCategory } from '../shared/categories.js';

const origin = 'https://budget.example.test';
const config = { configured: true as const, apiBaseUrl: 'https://api.example.test' };
const routes: Record<string, Route> = {
  'auth/parameters': 'parameters', 'auth/register': 'register', 'auth/login': 'login',
  'auth/logout': 'logout', 'account/status': 'status', 'account/setup': 'setup',
  'account/unlock': 'unlock', 'account/lock': 'lock',
  account: 'erase', budget: 'budget',
};

function fixture(gate?: SecurityGate) {
  process.env.APP_ORIGIN = origin;
  const repository = new MemoryRepository();
  const secrets = { lookupKey: randomBytes(32).toString('base64url'), pepper: randomBytes(32).toString('base64url') };
  const authentication = new AuthenticationService(repository, secrets);
  const service = new BudgetService(repository, Date.now, secrets.pepper);
  const handle = createHandler(() => ({ authentication, service }), gate ? () => gate : undefined);
  const policy = createPolicyHandler(gate ? () => gate : undefined);
  const requests: { path: string; method: string; headers: Headers; body: string }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), path = url.pathname.replace(/^\/api\//, '');
    assert.equal(url.origin, config.apiBaseUrl, 'no identity, bank, or AI endpoint is contacted');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.cache, 'no-store');
    const headers = new Headers(init?.headers); headers.set('origin', origin);
    const method = init?.method ?? 'GET', body = String(init?.body ?? '');
    requests.push({ path, method, headers, body });
    assert.ok(path === 'security/policy' || path in routes, 'the browser uses only declared application endpoints');
    const request = { method, headers, body: new Response(body).body } as never;
    const response = path === 'security/policy' ? await policy(request) : await handle(request, routes[path]);
    return new Response(response.jsonBody === undefined ? null : JSON.stringify(response.jsonBody), {
      status: response.status, headers: response.headers as HeadersInit,
    });
  };
  return { repository, requests, fetcher };
}

test('a stale device cannot discard newly encrypted payments, categories or appearance choices', async () => {
  const { fetcher } = fixture();
  const username = 'synthetic-payment-compatibility', password = 'Synthetic payment check password 2026!';
  const authA = await authenticate(config, username, password, true, fetcher);
  const first = new BudgetSession(new BudgetApi(config, authA, fetcher));
  let second: BudgetSession | undefined;
  try {
    await first.checkStatus(); await first.open(password, true);
    const authB = await authenticate(config, username, password, false, fetcher);
    second = new BudgetSession(new BudgetApi(config, authB, fetcher));
    await second.checkStatus(); await second.open(password);
    const oldDocument = structuredClone(second.snapshot().ledger!);
    assert.equal(oldDocument.fixedPayments, undefined);
    assert.equal(oldDocument.expenseCategories, undefined);
    const paymentId = crypto.randomUUID();
    let edited = saveFixedPayment(first.snapshot().ledger!, {
      id: paymentId, name: 'Synthetic car payment', category: 'Car', monthlyAmount: '300', dueDay: 20,
      startMonth: monthId(), endMonth: '', isApplied: true, payoffBalance: '1500', annualRate: '5', rateType: 'apr', history: [],
    });
    edited = setFixedPaymentBudget(edited, paymentId, monthId(), '300');
    edited = recordFixedPaymentExpense(edited, paymentId, {
      monthID: monthId(), date: monthId() + '-' + String(new Date().getDate()).padStart(2, '0'), amount: '200', interest: '6.25',
    });
    first.edit({ ...addExpenseCategory(edited, 'Synthetic veterinary'), animationsEnabled: false, darkModeEnabled: true });
    await first.flush();
    oldDocument.months[0]!.periods[0]!.realistic.extra = '12';
    second.edit(oldDocument); await second.flush();
    assert.equal(second.snapshot().phase, 'conflict');
    await second.open(password);
    assert.equal(second.snapshot().phase, 'ready');
    assert.equal(second.snapshot().ledger!.fixedPayments![0]!.id, paymentId);
    assert.equal(second.snapshot().ledger!.expenseCategories!.some(category => category.name === 'Synthetic veterinary' && category.isActive), true);
    assert.equal(second.snapshot().ledger!.months[0]!.expenseCategories!.includes('Synthetic veterinary'), true);
    assert.equal(second.snapshot().ledger!.animationsEnabled, false);
    assert.equal(second.snapshot().ledger!.darkModeEnabled, true);
    const linked = second.snapshot().ledger!.months[0]!.transactions.filter(transaction => transaction.fixedPaymentId === paymentId);
    assert.equal(linked.length, 1);
    assert.equal(linked[0]!.amount, '200.00');
    assert.equal(second.snapshot().ledger!.fixedPayments![0]!.history[0]!.id, linked[0]!.id);
    assert.equal(second.snapshot().ledger!.fixedPayments![0]!.payoffBalance, '1306.25');
    assert.equal(second.snapshot().ledger!.months[0]!.periods.flatMap(period => period.budgeted.expenses)
      .filter(entry => entry.fixedPaymentId === paymentId).length, 1);
  } finally { first.dispose(); second?.dispose(); }
});

test('real browser crypto and API archive two devices on the third wrong password and restore their unchanged encrypted budget after review', async () => {
  const { repository, requests, fetcher } = fixture();
  const username = 'synthetic-device-check', password = 'Example-only password 6148!';
  const authA = await authenticate(config, username, password, true, fetcher);
  const apiA = new BudgetApi(config, authA, fetcher), deviceA = new BudgetSession(apiA);
  let deviceB: BudgetSession | undefined, recovered: BudgetSession | undefined;
  try {
    await deviceA.checkStatus();
    assert.equal(deviceA.snapshot().phase, 'new');
    await deviceA.open(password, true);
    assert.equal(deviceA.snapshot().phase, 'ready');
    const edited = structuredClone(deviceA.snapshot().ledger!);
    edited.months[0].periods[0].realistic.payroll = '4321.09';
    deviceA.edit(edited); await deviceA.flush();
    assert.equal(deviceA.snapshot().saving, false);
    const snapshot = await repository.read(authA.accountId);
    const stored = JSON.stringify(snapshot);
    assert.ok(snapshot.ledger?.payload);
    assert.doesNotMatch(stored, /4321\.09|payroll|realistic|months|Example-only password/);
    const proof = JSON.parse(requests.find(r => r.path === 'auth/register')!.body).proof;
    assert.equal(stored.includes(proof), false, 'the server stores a slow verifier, not the login proof');
    assert.equal(requests.some(r => r.body.includes(password)), false, 'the password never leaves the client');

    const authB = await authenticate(config, username, password, false, fetcher);
    deviceB = new BudgetSession(new BudgetApi(config, authB, fetcher));
    await deviceB.checkStatus(); await deviceB.open(password);
    assert.equal(deviceB.snapshot().ledger!.months[0].periods[0].realistic.payroll, '4321.09');
    const secondEdit = structuredClone(deviceB.snapshot().ledger!);
    secondEdit.months[0].periods[0].realistic.extra = '67.89';
    deviceB.edit(secondEdit); await deviceB.flush(); await deviceA.checkStatus();
    assert.equal(deviceA.snapshot().ledger!.months[0].periods[0].realistic.extra, '67.89');

    const staleSave = requests.filter(r => r.path === 'budget' && r.method === 'PUT').at(-1)!;
    const beforeArchive = await repository.read(authA.accountId);
    for (let n = 0; n < 3; n++) assert.equal(await deviceA.reauthenticate('x'), false);
    assert.equal(deviceA.snapshot().phase, 'archived');
    assert.equal(deviceA.snapshot().message, 'Account locked pending administrator review for security purposes.');
    assert.equal(deviceA.snapshot().ledger, undefined);
    assert.equal(apiA.isAuthenticated(), false);
    await deviceB.checkStatus();
    assert.equal(deviceB.snapshot().phase, 'archived');
    assert.equal(deviceB.snapshot().ledger, undefined);
    const archived = await repository.read(authA.accountId);
    assert.equal(archived.access?.state, 'archived');
    assert.deepEqual(archived.access?.credentials, beforeArchive.access?.credentials);
    assert.deepEqual(archived.access?.sessions, []);
    assert.deepEqual(archived.access?.grants, []);
    assert.deepEqual(archived.ledger, beforeArchive.ledger);
    const late = await fetcher(config.apiBaseUrl + '/api/budget', {
      method: 'PUT', headers: staleSave.headers, body: staleSave.body, credentials: 'omit', cache: 'no-store',
    });
    assert.equal(late.status, 423);
    assert.deepEqual(await late.json(), { code: 'ACCOUNT_ARCHIVED' });
    assert.deepEqual((await repository.read(authA.accountId)).ledger, beforeArchive.ledger);
    await assert.rejects(authenticate(config, username, password, false, fetcher), (error: AuthError) => error.code === 'ACCOUNT_ARCHIVED');

    const review = new AccountReviewService(repository);
    const [record] = await review.list();
    await review.reopen({ accountId: record.accountId, archiveId: record.archiveId, expectedVersion: record.version, resolution: 'user-error' });
    const stale = await fetcher(config.apiBaseUrl + '/api/account/status', {
      headers: { Authorization: 'Bearer ' + authB.accessToken }, credentials: 'omit', cache: 'no-store',
    });
    assert.equal(stale.status, 401, 'reopening never restores a revoked device session');
    const fresh = await authenticate(config, username, password, false, fetcher);
    recovered = new BudgetSession(new BudgetApi(config, fresh, fetcher));
    await recovered.checkStatus(); await recovered.open(password);
    assert.equal(recovered.snapshot().phase, 'ready');
    assert.equal(recovered.snapshot().ledger!.months[0].periods[0].realistic.payroll, '4321.09');
    assert.equal(recovered.snapshot().ledger!.months[0].periods[0].realistic.extra, '67.89');
    assert.deepEqual((await repository.read(authA.accountId)).ledger, beforeArchive.ledger);
    assert.equal(requests.some(r => r.body.includes(password)), false);
    assert.equal(requests.some(r => r.body.includes('"pin"')), false);
  } finally { deviceA.dispose(); deviceB?.dispose(); recovered?.dispose(); }
});

test('site lockdown clears two web sessions without deleting encrypted budgets and recovery rejects their old credentials', async () => {
  let locked = false, generation = 1;
  const gate: SecurityGate = {
    async check(expected) {
      if (locked) throw new ApiError(503, 'SERVICE_LOCKED');
      if (expected !== undefined && expected !== generation) throw new ApiError(401, 'AUTH_REQUIRED');
      return generation;
    },
    async status() { return { schemaVersion: 1, state: locked ? 'locked' : 'open', generation }; },
  };
  const { repository, fetcher } = fixture(gate);
  const username = 'synthetic-lockdown-check', password = 'Example-only password 8163!';
  const securityA = new SecurityMonitor({}), securityB = new SecurityMonitor({});
  const authA = await authenticate(config, username, password, true, fetcher, securityA);
  const oldBearer = authA.accessToken;
  const deviceA = new BudgetSession(new BudgetApi(config, authA, fetcher, securityA));
  let deviceB: BudgetSession | undefined, recovered: BudgetSession | undefined;
  try {
    await deviceA.checkStatus(); await deviceA.open(password, true);
    const edited = structuredClone(deviceA.snapshot().ledger!);
    edited.months[0].periods[0].realistic.payroll = '1234.56';
    deviceA.edit(edited); await deviceA.flush();
    const authB = await authenticate(config, username, password, false, fetcher, securityB);
    deviceB = new BudgetSession(new BudgetApi(config, authB, fetcher, securityB));
    await deviceB.checkStatus(); await deviceB.open(password);
    const before = await repository.read(authA.accountId);

    locked = true; generation = 2;
    await deviceA.checkStatus(); await deviceB.checkStatus();
    for (const [device, monitor] of [[deviceA, securityA], [deviceB, securityB]] as const) {
      assert.equal(monitor.snapshot().phase, 'locked');
      assert.equal(device.snapshot().ledger, undefined);
      assert.equal(device.api.isAuthenticated(), false);
    }
    const during = await repository.read(authA.accountId);
    assert.deepEqual(during.ledger, before.ledger, 'global incident control does not erase financial records');
    assert.ok(during.access?.credentials, 'global control is separate from account password archival');

    locked = false; generation = 3;
    const stale = await fetcher(config.apiBaseUrl + '/api/account/status', {
      headers: { Authorization: 'Bearer ' + oldBearer }, credentials: 'omit', cache: 'no-store',
    });
    assert.equal(stale.status, 401);
    const fresh = await authenticate(config, username, password, false, fetcher);
    recovered = new BudgetSession(new BudgetApi(config, fresh, fetcher));
    await recovered.checkStatus(); await recovered.open(password);
    assert.equal(recovered.snapshot().phase, 'ready');
    assert.equal(recovered.snapshot().ledger!.months[0].periods[0].realistic.payroll, '1234.56');
    assert.deepEqual((await repository.read(authA.accountId)).ledger, before.ledger);
  } finally { deviceA.dispose(); deviceB?.dispose(); recovered?.dispose(); }
});

test('three wrong public account passwords archive the account and preserve its encrypted budget', async () => {
  const { repository, fetcher } = fixture();
  const username = 'synthetic-password-check', password = 'Example-only password 4937!';
  const auth = await authenticate(config, username, password, true, fetcher);
  const device = new BudgetSession(new BudgetApi(config, auth, fetcher));
  try {
    await device.checkStatus(); await device.open(password, true);
    const before = await repository.read(auth.accountId);
    for (let n = 0; n < 3; n++) {
      await assert.rejects(authenticate(config, username, 'An incorrect example password!', false, fetcher),
        (error: AuthError) => error.code === (n === 2 ? 'ACCOUNT_ARCHIVED' : 'INVALID_LOGIN'));
    }
    const after = await repository.read(auth.accountId);
    assert.equal(after.access?.state, 'archived');
    assert.equal(after.access?.failures, 3);
    assert.deepEqual(after.access?.credentials, before.access?.credentials);
    assert.deepEqual(after.ledger, before.ledger);
    await device.checkStatus();
    assert.equal(device.snapshot().phase, 'archived');
    assert.equal(device.snapshot().ledger, undefined);
  } finally { device.dispose(); }
});
