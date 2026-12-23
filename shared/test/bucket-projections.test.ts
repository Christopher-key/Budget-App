import assert from 'node:assert/strict';
import test from 'node:test';
import { bucketBalances, bucketProjections, emptyLedger, newMonth } from '../model.js';

test('each bucket projects only outstanding amounts through its own last payday', () => {
  const now = new Date(2026, 11, 10);
  const ledger = emptyLedger(now);
  const december = ledger.months[0]!;
  const march = newMonth('2027-03');
  march.paySchedule.days = [5, 15];
  ledger.months.unshift(march);
  const fun = { id: 'fun', name: 'Fun', contribution: '20', withdrawal: '' };
  december.periods[0]!.realistic.bucketEntries.push({ ...fun, contribution: '680' });
  december.periods[0]!.budgeted.bucketEntries.push(fun);
  march.periods[1]!.budgeted.bucketEntries.push(fun);
  march.periods[0]!.budgeted.bucketEntries.push({ ...fun, id: 'trip', withdrawal: '5' }, { ...fun, contribution: '0' });
  december.periods[1]!.budgeted.bucketEntries.push({ ...fun, id: 'paid' });
  december.periods[1]!.realistic.bucketEntries.push({ ...fun, id: 'paid', contribution: '15' });
  const result = bucketProjections(ledger, bucketBalances(ledger), now);
  assert.equal(result.size, 2);
  assert.deepEqual(result.get('fun'), { balance: 70000n, asOf: new Date(2027, 2, 15) });
  assert.deepEqual(result.get('trip'), { balance: 1500n, asOf: new Date(2027, 2, 5) });
});

test('December Home shows the January Europe plan separately from savings', () => {
  const now = new Date(2026, 11, 23);
  const ledger = emptyLedger(now);
  const january = newMonth('2027-01');
  january.paySchedule.days = [1, 14];
  ledger.months.push(january);
  ledger.savingsBuckets.push({ id: 'eu', name: 'Europe', target: '5000', isActive: true });
  january.periods[0]!.budgeted.bucketEntries.push({ id: 'eu', name: 'Europe', contribution: '300', withdrawal: '' });
  const balances = bucketBalances(ledger);
  const projected = bucketProjections(ledger, balances, now).get('eu');
  assert.equal(balances.get('eu'), 0n);
  assert.equal(projected?.balance, 30000n);
  assert.equal(projected?.asOf.toLocaleDateString('en-GB'), '01/01/2027');
});
