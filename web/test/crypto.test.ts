import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyLedger, monthSummary, newMonth, validateLedger } from '../../shared/model.js';
import { addExpenseCategory, monthExpenseCategories, setExpenseCategoryActive } from '../../shared/categories.js';
import { saveFixedPayment, recordFixedPayment, recordFixedPaymentExpense, setFixedPaymentBudget, undoFixedPaymentExpense } from '../../shared/fixed-payments.js';
import { createDataKey, decode, decryptLedger, encode, encryptLedger, passwordKeys, randomSalt, unwrapDataKey, validateBlob, validatePassword } from '../src/crypto.js';

const accountId = encode(new Uint8Array(32).fill(7));
const otherAccount = encode(new Uint8Array(32).fill(8));
const password = 'a long synthetic password';

test('account appearance preferences survive encrypted roundtrips while legacy ledgers retain their shape', async () => {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const legacy = emptyLedger(new Date(2026, 10, 17, 12));
  for (const ledger of [legacy, { ...legacy, animationsEnabled: false, darkModeEnabled: false }, { ...legacy, animationsEnabled: true, darkModeEnabled: true }]) {
    const blob = await encryptLedger(key, accountId, 1, 1, ledger);
    assert.doesNotMatch(JSON.stringify(blob), /animationsEnabled|darkModeEnabled/);
    const restored = await decryptLedger(key, accountId, 1, 1, blob);
    assert.deepEqual(restored, ledger);
    assert.equal(Object.hasOwn(restored, 'animationsEnabled'), Object.hasOwn(ledger, 'animationsEnabled'));
    assert.equal(Object.hasOwn(restored, 'darkModeEnabled'), Object.hasOwn(ledger, 'darkModeEnabled'));
  }
});

test('appearance preferences require a boolean when present', () => {
  const ledger = emptyLedger();
  for (const preference of ['animationsEnabled', 'darkModeEnabled']) {
    for (const value of [undefined, null, 0, 1, 'false', 'true', [], {}, new Boolean(false)]) {
      assert.throws(() => validateLedger({ ...ledger, [preference]: value }), /Invalid budget data/);
    }
  }
});

test('custom categories and historical visibility survive encrypted roundtrips without exposing names', async () => {
  const now = new Date(2026, 10, 17, 12), key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  let ledger = emptyLedger(now);
  ledger.months.push(newMonth('2026-10'));
  ledger.months[0]!.periods[0]!.realistic.expenses.find(entry => entry.name === 'Home')!.amount = '125';
  ledger = addExpenseCategory(ledger, 'Synthetic veterinary', now);
  ledger = setExpenseCategoryActive(ledger, 'Home', false, now);
  const blob = await encryptLedger(key, accountId, 3, 9, ledger);
  assert.doesNotMatch(JSON.stringify(blob), /Synthetic veterinary|expenseCategories|isActive/);
  const restored = await decryptLedger(key, accountId, 3, 9, blob);
  assert.deepEqual(restored, ledger);
  assert.equal(monthExpenseCategories(restored.months.find(month => month.id === '2026-10')!).includes('Synthetic veterinary'), false);
  const current = restored.months.find(month => month.id === '2026-11')!;
  assert.equal(monthExpenseCategories(current).includes('Home'), false);
  assert.equal(current.periods[0]!.realistic.expenses.find(entry => entry.name === 'Home')!.amount, '125.00');
});

test('optional fixed-payment definitions, payoff history and plan snapshots survive encrypted roundtrips', async () => {
  const now = new Date(2026, 10, 17, 12), key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  let ledger = saveFixedPayment(emptyLedger(now), {
    id: crypto.randomUUID(), name: 'Synthetic payoff', category: 'Car', monthlyAmount: '100', dueDay: 31,
    startMonth: '2026-11', endMonth: '', isApplied: true, payoffBalance: '1000', annualRate: '12', rateType: 'apr', history: [],
  }, now);
  ledger = setFixedPaymentBudget(ledger, ledger.fixedPayments![0]!.id, '2026-11', '100', now);
  ledger = recordFixedPayment(ledger, ledger.fixedPayments![0]!.id, '100', now);
  const blob = await encryptLedger(key, accountId, 2, 7, ledger);
  assert.doesNotMatch(JSON.stringify(blob), /Synthetic payoff|payoffBalance|monthlyAmount|fixedPaymentId/);
  const restored = await decryptLedger(key, accountId, 2, 7, blob);
  assert.deepEqual(restored, ledger);
  assert.equal(restored.fixedPayments![0]!.payoffBalance, '910.00');
  assert.equal(restored.fixedPayments![0]!.history.length, 1);
  assert.equal(restored.months[0]!.periods.flatMap(period => period.budgeted.expenses).filter(entry => entry.fixedPaymentId).length, 1);
});

test('linked actual payments and recurring records stay coherent through encryption, correction and undo', async () => {
  const now = new Date(2026, 10, 17, 12), key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const loanId = crypto.randomUUID(), policyId = crypto.randomUUID();
  let ledger = saveFixedPayment(emptyLedger(now), {
    id: loanId, name: 'Synthetic linked loan', category: 'Car', monthlyAmount: '100', dueDay: 20,
    startMonth: '2026-11', endMonth: '', isApplied: true, payoffBalance: '1000', annualRate: '12', rateType: 'apr', history: [],
  }, now);
  ledger = saveFixedPayment(ledger, {
    id: policyId, name: 'Synthetic policy', category: 'Insurance', monthlyAmount: '90', dueDay: 1,
    startMonth: '2026-11', endMonth: '', isApplied: true, payoffBalance: '', annualRate: '0', rateType: 'apr', history: [],
  }, now);
  ledger = recordFixedPaymentExpense(ledger, loanId, { monthID: '2026-11', date: '2026-11-17', amount: '100', interest: '10' }, now);
  ledger = recordFixedPaymentExpense(ledger, policyId, { monthID: '2026-11', date: '2026-11-17', amount: '90' }, now);
  ledger = recordFixedPaymentExpense(ledger, loanId, { monthID: '2026-11', date: '2026-11-17', amount: '120', interest: '10' }, now);
  const blob = await encryptLedger(key, accountId, 4, 8, ledger);
  assert.doesNotMatch(JSON.stringify(blob), /Synthetic linked loan|fixedPaymentId|budgetMonth/);
  const restored = await decryptLedger(key, accountId, 4, 8, blob);
  assert.deepEqual(restored, ledger);
  assert.equal(restored.months[0]!.transactions.length, 2);
  assert.equal(monthSummary(restored.months[0]!, 'realistic').expenses, 21000n);
  for (const transaction of restored.months[0]!.transactions) {
    assert.equal(restored.fixedPayments!.find(payment => payment.id === transaction.fixedPaymentId)!.history[0]!.id, transaction.id);
  }
  const reversed = undoFixedPaymentExpense(restored, loanId, '2026-11', now);
  assert.equal(reversed.fixedPayments!.find(payment => payment.id === loanId)!.payoffBalance, '1000.00');
  assert.equal(monthSummary(reversed.months[0]!, 'realistic').expenses, 9000n);
});

test('slow password derivation is repeatable and wrapped data keys require the correct password and account', async () => {
  const salt = randomSalt();
  const first = await passwordKeys(password, salt), second = await passwordKeys(password, salt), wrong = await passwordKeys(password + 'x', salt);
  assert.equal(first.proof, second.proof); assert.notEqual(first.proof, wrong.proof);
  assert.equal(first.wrappingKey.extractable, false);
  const created = await createDataKey(first.wrappingKey, accountId);
  assert.equal(created.dataKey.extractable, false);
  assert.equal(decode(created.wrappedKey.data).length, 48);
  const unlocked = await unwrapDataKey(second.wrappingKey, created.wrappedKey, accountId);
  assert.equal(unlocked.extractable, false);
  await assert.rejects(crypto.subtle.exportKey('raw', unlocked));
  await assert.rejects(unwrapDataKey(wrong.wrappingKey, created.wrappedKey, accountId));
  await assert.rejects(unwrapDataKey(first.wrappingKey, created.wrappedKey, otherAccount));
});

test('password proof derivation accepts short nonempty attempts while account creation retains its length policy', async () => {
  const salt = randomSalt(), valid = await passwordKeys(password, salt), short = await passwordKeys('x', salt), repeated = await passwordKeys('x', salt);
  assert.match(short.proof, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(short.proof, repeated.proof); assert.notEqual(short.proof, valid.proof);
  const created = await createDataKey(valid.wrappingKey, accountId);
  await assert.rejects(unwrapDataKey(short.wrappingKey, created.wrappedKey, accountId));
  assert.throws(() => validatePassword('x'), /12/);
  assert.doesNotThrow(() => validatePassword(password));
  for (const invalid of ['', 'x'.repeat(129)]) await assert.rejects(passwordKeys(invalid, salt));
});

test('fresh AES-GCM nonces hide ledger contents and authenticated context blocks replay across accounts and versions', async () => {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const ledger = emptyLedger(); ledger.months[0].periods[0].realistic.payroll = '5432.10';
  const first = await encryptLedger(key, accountId, 2, 4, ledger), second = await encryptLedger(key, accountId, 2, 4, ledger);
  assert.notEqual(first.iv, second.iv); assert.notEqual(first.data, second.data);
  assert.ok(!JSON.stringify(first).includes('5432.10')); assert.ok(!JSON.stringify(first).includes('payroll'));
  assert.deepEqual(await decryptLedger(key, accountId, 2, 4, first), ledger);
  await assert.rejects(decryptLedger(key, otherAccount, 2, 4, first));
  await assert.rejects(decryptLedger(key, accountId, 3, 4, first));
  await assert.rejects(decryptLedger(key, accountId, 2, 5, first));
  const tampered = { ...first, data: encode(Uint8Array.from(decode(first.data), (byte, i) => i === 0 ? byte ^ 1 : byte)) };
  await assert.rejects(decryptLedger(key, accountId, 2, 4, tampered));
});

test('invalid encryption schemas, noncanonical base64, oversized and short fields fail closed', () => {
  for (const invalid of ['', 'AA=', 'Zh', '!', 'A']) assert.throws(() => decode(invalid));
  const blob = { v: 1, iv: encode(new Uint8Array(12)), data: encode(new Uint8Array(16)) };
  assert.deepEqual(validateBlob(blob), blob);
  for (const invalid of [null, {}, { ...blob, v: 2 }, { ...blob, iv: encode(new Uint8Array(11)) }, { ...blob, data: encode(new Uint8Array(15)) }, { ...blob, plaintext: 'sensitive' }, { ...blob, data: 'A'.repeat(1_500_001) }]) assert.throws(() => validateBlob(invalid));
});
