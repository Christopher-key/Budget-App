import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { MemoryRepository } from '../dist/api/src/repository.js';
import { BudgetService } from '../dist/api/src/service.js';
import { AccountReviewService } from '../dist/api/src/account-security.js';
import { fixture, proof, encrypted, errorIs, unlockInput, now, config } from './helpers.mjs';

async function save(f) {
  const envelope = await f.service.budget(f.identity, f.grant.unlockToken);
  const payload = encrypted('Synthetic payroll 2345.67 Home 765.43');
  await f.service.save(f.identity, f.grant.unlockToken, { ...envelope, payload });
  return { ...envelope, payload };
}

test('login and unlock share three failures, archive ciphertext and credentials, and revoke every device', async () => {
  const f = await fixture(); await save(f);
  const second = await f.auth.login(f.credentials);
  const secondIdentity = await f.auth.authenticate(new Headers({ Authorization: 'Bearer ' + second.token }));
  const before = await f.repository.read(f.identity.ownerId);
  const otherInstance = new BudgetService(f.repository, () => now, config.pepper);
  await assert.rejects(f.auth.login({ ...f.credentials, proof: proof() }), errorIs(401, 'INVALID_LOGIN'));
  await assert.rejects(otherInstance.unlock(secondIdentity, unlockInput()), errorIs(401, 'INCORRECT_PASSWORD'));
  await assert.rejects(f.service.unlock(f.identity, unlockInput()), errorIs(423, 'ACCOUNT_ARCHIVED'));
  const archived = await f.repository.read(f.identity.ownerId);
  assert.equal(archived.access.state, 'archived');
  assert.equal(archived.access.failures, 3);
  assert.equal(archived.access.epoch, before.access.epoch);
  assert.equal(archived.access.revision, before.access.revision);
  assert.deepEqual(archived.ledger, before.ledger);
  assert.deepEqual(archived.access.credentials, before.access.credentials);
  assert.deepEqual(archived.access.sessions, []);
  assert.deepEqual(archived.access.grants, []);
  for (const token of [f.session.token, second.token]) await assert.rejects(f.auth.authenticate(new Headers({ Authorization: 'Bearer ' + token })), errorIs(423, 'ACCOUNT_ARCHIVED'));
  for (const input of [f.credentials, { ...f.credentials, proof: proof() }]) await assert.rejects(f.auth.login(input), errorIs(423, 'ACCOUNT_ARCHIVED'));
  await assert.rejects(f.service.budget(f.identity, f.grant.unlockToken), errorIs(423, 'ACCOUNT_ARCHIVED'));
  await assert.rejects(f.service.unlock(f.identity, unlockInput(f.credentials.proof)), errorIs(423, 'ACCOUNT_ARCHIVED'));
  assert.deepEqual((await f.repository.read(f.identity.ownerId)).access.sessions, []);
});

test('correct account password resets failures and duplicate failed requests never count twice', async () => {
  const f = await fixture(), first = unlockInput();
  await assert.rejects(f.service.unlock(f.identity, first), errorIs(401, 'INCORRECT_PASSWORD'));
  await assert.rejects(f.service.unlock(f.identity, { ...first, attemptId: first.attemptId.toUpperCase() }), errorIs(401, 'INCORRECT_PASSWORD'));
  assert.equal((await f.repository.read(f.identity.ownerId)).access.failures, 1);
  await assert.rejects(f.service.unlock(f.identity, { ...first, proof: f.credentials.proof }), errorIs(400, 'INVALID_DATA'));
  await f.service.unlock(f.identity, unlockInput(f.credentials.proof));
  assert.equal((await f.repository.read(f.identity.ownerId)).access.failures, 0);
  await assert.rejects(f.service.unlock(f.identity, first), errorIs(401, 'INCORRECT_PASSWORD'));
  assert.equal((await f.repository.read(f.identity.ownerId)).access.failures, 0);
  await assert.rejects(f.service.unlock(f.identity, unlockInput()), errorIs(401, 'INCORRECT_PASSWORD'));
  await f.auth.login(f.credentials);
  assert.equal((await f.repository.read(f.identity.ownerId)).access.failures, 0);
});

test('legacy four-digit PINs cannot unlock or set up the ledger', async () => {
  const f = await fixture();
  const before = await f.repository.read(f.identity.ownerId);
  await assert.rejects(f.service.unlock(f.identity, { pin: '2048', attemptId: randomUUID() }), errorIs(400, 'INVALID_DATA'));
  await assert.rejects(f.service.unlock(f.identity, unlockInput('2048')), errorIs(400, 'INVALID_DATA'));
  assert.deepEqual(await f.repository.read(f.identity.ownerId), before);
  const fresh = await fixture(undefined, { setup: false });
  await assert.rejects(fresh.service.setup(fresh.identity, { pin: '2048', attemptId: randomUUID(), expectedEpoch: 1, startEmpty: true, payload: encrypted() }), errorIs(400, 'INVALID_DATA'));
});

test('server stores and returns only ciphertext and rejects plaintext financial payloads', async () => {
  const f = await fixture(); const input = await save(f);
  const snapshot = await f.repository.read(f.identity.ownerId);
  assert.deepEqual(snapshot.ledger.payload, input.payload);
  assert.ok(!JSON.stringify(snapshot).includes('2345.67'));
  assert.ok(!('ledger' in snapshot.ledger));
  for (const payload of [{ payroll: '1234.56' }, { ...input.payload, extra: 'financial field' }, { ...input.payload, iv: 'short' }, { ...input.payload, data: 'A'.repeat(1500004) }]) {
    await assert.rejects(f.service.save(f.identity, f.grant.unlockToken, { epoch: f.grant.epoch, revision: 1, payload }), errorIs(400, 'INVALID_DATA'));
  }
});

test('unlock grants are tied to authenticated device sessions and account boundaries', async () => {
  const f = await fixture();
  const second = await f.auth.login(f.credentials);
  const otherIdentity = await f.auth.authenticate(new Headers({ Authorization: 'Bearer ' + second.token }));
  await assert.rejects(f.service.budget(otherIdentity, f.grant.unlockToken), errorIs(423, 'LOCKED'));
  const otherGrant = await f.service.unlock(otherIdentity, unlockInput(f.credentials.proof));
  assert.ok((await f.service.budget(otherIdentity, otherGrant.unlockToken)).payload);
  const unrelated = await fixture(f.repository, { username: 'another-account' });
  await assert.rejects(unrelated.service.budget(unrelated.identity, f.grant.unlockToken), errorIs(423, 'LOCKED'));
});

test('logout invalidates an already-verified session in subsequent service and CAS retries', async () => {
  const f = await fixture(); await f.auth.logout(f.identity);
  await assert.rejects(f.service.budget(f.identity, f.grant.unlockToken), errorIs(401, 'AUTH_REQUIRED'));
  await assert.rejects(f.service.unlock(f.identity, unlockInput(f.credentials.proof)), errorIs(401, 'AUTH_REQUIRED'));
});

test('revisions reject a stale device save while status reports newer changes', async () => {
  const f = await fixture(), stale = await f.service.budget(f.identity, f.grant.unlockToken);
  await save(f);
  await assert.rejects(f.service.save(f.identity, f.grant.unlockToken, stale), errorIs(409, 'REVISION_CONFLICT'));
  assert.equal((await f.service.status(f.identity)).revision, 1);
});

test('expired, revoked and stale grants cannot read or save', async () => {
  const f = await fixture(), original = await f.service.budget(f.identity, f.grant.unlockToken);
  f.setTime(now + 600000);
  await assert.rejects(f.service.budget(f.identity, f.grant.unlockToken), errorIs(423, 'LOCKED'));
  await assert.rejects(f.service.save(f.identity, f.grant.unlockToken, original), errorIs(423, 'LOCKED'));
  const grant = await f.service.unlock(f.identity, unlockInput(f.credentials.proof));
  await f.service.lock(f.identity, grant.unlockToken);
  await assert.rejects(f.service.budget(f.identity, grant.unlockToken), errorIs(423, 'LOCKED'));
});

test('manual erase requires authenticated unlock and stale sessions cannot resurrect a recreated account', async () => {
  const f = await fixture(), old = await f.service.budget(f.identity, f.grant.unlockToken);
  await assert.rejects(f.service.erase(f.identity, undefined, old.epoch), errorIs(423, 'LOCKED'));
  const erased = await f.service.erase(f.identity, f.grant.unlockToken, old.epoch);
  const recreated = await f.auth.register(f.credentials, 'new-device');
  const newIdentity = await f.auth.authenticate(new Headers({ Authorization: 'Bearer ' + recreated.token }));
  await assert.rejects(f.service.setup(f.identity, { proof: f.credentials.proof, attemptId: randomUUID(), expectedEpoch: erased.epoch, startEmpty: true, payload: encrypted() }), errorIs(401, 'AUTH_REQUIRED'));
  await assert.rejects(f.service.save(f.identity, f.grant.unlockToken, old), errorIs(401, 'AUTH_REQUIRED'));
  assert.equal((await f.service.status(newIdentity)).state, 'new');
});

test('in-flight save cannot recreate ciphertext after atomic erasure wins its CAS', async () => {
  const inner = new MemoryRepository(); let enabled = false, release, reached;
  const pending = new Promise(resolve => { reached = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  const repository = {
    read: (...args) => inner.read(...args), consumeRate: (...args) => inner.consumeRate(...args),
    async commit(ownerId, etag, access, ledger) {
      if (enabled && ledger?.revision === 1) { enabled = false; reached(); await resume; }
      return inner.commit(ownerId, etag, access, ledger);
    },
  };
  const f = await fixture(repository), old = await f.service.budget(f.identity, f.grant.unlockToken);
  enabled = true;
  const saving = f.service.save(f.identity, f.grant.unlockToken, old);
  await pending;
  await f.service.erase(f.identity, f.grant.unlockToken, old.epoch); release();
  await assert.rejects(saving, errorIs(401, 'AUTH_REQUIRED'));
  assert.equal((await inner.read(f.identity.ownerId)).ledger, null);
});

test('expensive authenticated password routes share persistent account limits', async () => {
  const f = await fixture();
  const secondService = new BudgetService(f.repository, () => now, config.pepper);
  for (let i = 0; i < 19; i++) await f.repository.consumeRate((await import('../dist/api/src/security.js')).digest('password-work:' + f.identity.ownerId), 20, 60000, now);
  await assert.rejects(secondService.unlock(f.identity, unlockInput(f.credentials.proof)), errorIs(429, 'RATE_LIMITED'));
  assert.equal((await f.repository.read(f.identity.ownerId)).access.failures, 0);
});


test('an in-flight read rechecks account deletion before returning encrypted records', async () => {
  const inner = new MemoryRepository(); let enabled = false, release, reached;
  const pending = new Promise(resolve => { reached = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  const repository = {
    consumeRate: (...args) => inner.consumeRate(...args), commit: (...args) => inner.commit(...args),
    async read(ownerId, includeLedger = true) {
      const snapshot = await inner.read(ownerId, includeLedger);
      if (enabled && includeLedger && snapshot.ledger) { enabled = false; reached(); await resume; }
      return snapshot;
    },
  };
  const f = await fixture(repository);
  enabled = true;
  const reading = f.service.budget(f.identity, f.grant.unlockToken);
  await pending;
  await f.service.erase(f.identity, f.grant.unlockToken, f.grant.epoch);
  release();
  await assert.rejects(reading, errorIs(401, 'AUTH_REQUIRED'));
});

test('a login racing erasure cannot recreate credentials or issue a usable old session', async () => {
  const inner = new MemoryRepository(); let enabled = false, release, reached;
  const pending = new Promise(resolve => { reached = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  const repository = {
    read: (...args) => inner.read(...args), consumeRate: (...args) => inner.consumeRate(...args),
    async commit(ownerId, etag, access, ledger) {
      if (enabled && access.sessions?.length === 2) { enabled = false; reached(); await resume; }
      return inner.commit(ownerId, etag, access, ledger);
    },
  };
  const f = await fixture(repository);
  enabled = true;
  const login = f.auth.login(f.credentials);
  await pending;
  await f.service.erase(f.identity, f.grant.unlockToken, f.grant.epoch);
  release();
  await assert.rejects(login, errorIs(401, 'INVALID_LOGIN'));
  const snapshot = await inner.read(f.identity.ownerId);
  assert.equal(snapshot.access.credentials, undefined);
  assert.equal(snapshot.access.sessions, undefined);
  assert.equal(snapshot.ledger, null);
});

test('two concurrent failures across login and unlock reach exactly three without reissuing access', async () => {
  const f = await fixture();
  await assert.rejects(f.service.unlock(f.identity, unlockInput()), errorIs(401, 'INCORRECT_PASSWORD'));
  const outcomes = await Promise.allSettled([
    f.auth.login({ ...f.credentials, proof: proof() }),
    f.service.unlock(f.identity, unlockInput()),
  ]);
  assert.ok(outcomes.every(result => result.status === 'rejected'));
  const codes = outcomes.map(result => result.reason.code).sort();
  assert.ok(codes.includes('ACCOUNT_ARCHIVED'));
  assert.ok(codes.includes('INVALID_LOGIN') || codes.includes('INCORRECT_PASSWORD'));
  const saved = await f.repository.read(f.identity.ownerId);
  assert.equal(saved.access.failures, 3);
  assert.equal(saved.access.state, 'archived');
  assert.deepEqual(saved.access.sessions, []);
  assert.deepEqual(saved.access.grants, []);
});

test('a failed-password CAS retry counts that request once', async () => {
  const inner = new MemoryRepository(); let conflict = false;
  const repository = {
    read: (...args) => inner.read(...args), consumeRate: (...args) => inner.consumeRate(...args),
    async commit(ownerId, etag, access, ledger) {
      if (conflict && access.failures === 1) { conflict = false; return false; }
      return inner.commit(ownerId, etag, access, ledger);
    },
  };
  const f = await fixture(repository);
  conflict = true;
  await assert.rejects(f.auth.login({ ...f.credentials, proof: proof() }), errorIs(401, 'INVALID_LOGIN'));
  assert.equal((await inner.read(f.identity.ownerId)).access.failures, 1);
});

test('a successful login racing archive cannot issue a session after the archive CAS wins', async () => {
  const inner = new MemoryRepository(); let enabled = false, release, reached;
  const pending = new Promise(resolve => { reached = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  const repository = {
    read: (...args) => inner.read(...args), consumeRate: (...args) => inner.consumeRate(...args),
    async commit(ownerId, etag, access, ledger) {
      if (enabled && access.state === 'locked' && access.sessions?.length === 2) { enabled = false; reached(); await resume; }
      return inner.commit(ownerId, etag, access, ledger);
    },
  };
  const f = await fixture(repository);
  await assert.rejects(f.service.unlock(f.identity, unlockInput()), errorIs(401, 'INCORRECT_PASSWORD'));
  await assert.rejects(f.service.unlock(f.identity, unlockInput()), errorIs(401, 'INCORRECT_PASSWORD'));
  enabled = true;
  const login = f.auth.login(f.credentials);
  await pending;
  await assert.rejects(f.service.unlock(f.identity, unlockInput()), errorIs(423, 'ACCOUNT_ARCHIVED'));
  release();
  await assert.rejects(login, errorIs(423, 'ACCOUNT_ARCHIVED'));
  const archived = await inner.read(f.identity.ownerId);
  assert.equal(archived.access.state, 'archived');
  assert.deepEqual(archived.access.sessions, []);
  assert.deepEqual(archived.access.grants, []);
});

test('operator reopen preserves the original encrypted ledger and requires a new login and password unlock', async () => {
  const f = await fixture(); await save(f);
  const before = await f.repository.read(f.identity.ownerId);
  for (let i = 0; i < 2; i++) await assert.rejects(f.service.unlock(f.identity, unlockInput()), errorIs(401, 'INCORRECT_PASSWORD'));
  await assert.rejects(f.service.unlock(f.identity, unlockInput()), errorIs(423, 'ACCOUNT_ARCHIVED'));
  const review = new AccountReviewService(f.repository, () => now + 10_000);
  const [record] = await review.list();
  await review.reopen({ accountId: record.accountId, archiveId: record.archiveId, expectedVersion: record.version, resolution: 'user-error' });
  const reopened = await f.repository.read(f.identity.ownerId);
  assert.deepEqual(reopened.ledger, before.ledger);
  assert.deepEqual(reopened.access.credentials, before.access.credentials);
  assert.equal(reopened.access.epoch, before.access.epoch);
  assert.equal(reopened.access.revision, before.access.revision);
  await assert.rejects(f.auth.authenticate(new Headers({ Authorization: 'Bearer ' + f.session.token })), errorIs(401, 'AUTH_REQUIRED'));
  await assert.rejects(f.service.budget(f.identity, f.grant.unlockToken), errorIs(401, 'AUTH_REQUIRED'));
  const session = await f.auth.login(f.credentials);
  const identity = await f.auth.authenticate(new Headers({ Authorization: 'Bearer ' + session.token }));
  await assert.rejects(f.service.budget(identity, f.grant.unlockToken), errorIs(423, 'LOCKED'));
  const fresh = await f.service.unlock(identity, unlockInput(f.credentials.proof));
  assert.deepEqual(await f.service.budget(identity, fresh.unlockToken), { epoch: before.ledger.epoch, revision: before.ledger.revision, payload: before.ledger.payload });
});

test('ledger setup verifies the account password before creating ciphertext and clears a failed setup attempt', async () => {
  const f = await fixture(undefined, { setup: false });
  const input = { expectedEpoch: 1, startEmpty: true, payload: encrypted() };
  await assert.rejects(f.service.setup(f.identity, { ...unlockInput(), ...input }), errorIs(401, 'INCORRECT_PASSWORD'));
  const failed = await f.repository.read(f.identity.ownerId);
  assert.equal(failed.access.state, 'new');
  assert.equal(failed.access.failures, 1);
  assert.equal(failed.ledger, null);
  const grant = await f.service.setup(f.identity, { ...unlockInput(f.credentials.proof), ...input });
  const saved = await f.repository.read(f.identity.ownerId);
  assert.equal(saved.access.state, 'locked');
  assert.equal(saved.access.failures, 0);
  assert.equal(saved.access.verifier, undefined);
  assert.deepEqual((await f.service.budget(f.identity, grant.unlockToken)).payload, input.payload);
});
