import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { AccountReviewService, archiveProjection, failedPassword, passwordAttempt, successfulPassword } from '../dist/api/src/account-security.js';
import { MemoryRepository } from '../dist/api/src/repository.js';
import { config, encrypted, errorIs, now, proof, wrapped } from './helpers.mjs';

function account() {
  return { id: 'access', ownerId: proof(), state: 'locked', epoch: 7, version: 11, revision: 3,
    credentials: { salt: proof(), wrappedKey: wrapped(), verifier: { salt: proof(), hash: proof() } },
    sessions: [{ hash: proof(), issuedAt: now, expiresAt: now + 60_000 }], grants: [{ hash: proof(), sessionHash: proof(), issuedAt: now, expiresAt: now + 60_000 }] };
}
function fail(access, source = 'unavailable', time = now) {
  return failedPassword(access, passwordAttempt({ proof: proof(), attemptId: randomUUID() }, config.pepper), config.pepper, source, time);
}
function archive(access, sources = ['unavailable', 'unavailable', 'unavailable'], times = [now, now + 6000, now + 12000]) {
  return sources.reduce((current, source, index) => fail(current, source, times[index]), access);
}

test('archive assessment uses bounded source HMACs, timing and repeated archives', () => {
  const known = archive(account(), ['trusted-source-one', 'trusted-source-one', 'trusted-source-one']);
  assert.equal(known.archive.assessment, 'possible-user-error');
  assert.deepEqual(known.archive.signals, ['single-known-source']);
  assert.equal(known.failureEvidence.sourceTags.length, 1);
  assert.match(known.failureEvidence.sourceTags[0], /^[A-Za-z0-9_-]{43}$/);
  assert.ok(!JSON.stringify(known).includes('trusted-source-one'));
  const unknown = archive(account());
  assert.equal(unknown.archive.assessment, 'undetermined');
  assert.deepEqual(unknown.archive.signals, ['unknown-source']);
  const mixed = archive(account(), ['trusted-source-one', 'unavailable', 'trusted-source-one']);
  assert.equal(mixed.archive.assessment, 'undetermined');
  const multi = archive(account(), ['trusted-source-one', 'trusted-source-two', 'trusted-source-three']);
  assert.equal(multi.archive.assessment, 'suspected-attack');
  assert.ok(multi.archive.signals.includes('multiple-sources'));
  assert.equal(multi.failureEvidence.sourceTags.length, 3);
  const rapid = archive(account(), undefined, [now, now + 1000, now + 5000]);
  assert.equal(rapid.archive.assessment, 'suspected-attack');
  assert.ok(rapid.archive.signals.includes('rapid-failures'));
  const repeated = archive({ ...account(), failureEvidence: { previousArchiveAt: new Date(now - 60_000).toISOString() } });
  assert.equal(repeated.archive.assessment, 'suspected-attack');
  assert.ok(repeated.archive.signals.includes('repeat-archive-within-24h'));
  const stale = archive({ ...account(), failureEvidence: { previousArchiveAt: new Date(now - 86_400_001).toISOString() } });
  assert.equal(stale.archive.assessment, 'undetermined');
});

test('failure metadata never stores raw proof and duplicate attempt IDs preserve the counter', () => {
  const access = account(), input = { proof: proof(), attemptId: randomUUID() };
  const attempt = passwordAttempt(input, config.pepper);
  const first = failedPassword(access, attempt, config.pepper, '192.0.2.200', now);
  assert.equal(first.failures, 1);
  assert.ok(!JSON.stringify(first).includes(input.proof));
  assert.ok(!JSON.stringify(first).includes('192.0.2.200'));
  assert.deepEqual(Object.keys(first.badAttempts[0]).sort(), ['fingerprint', 'id']);
  assert.equal(failedPassword(first, attempt, config.pepper, '192.0.2.200', now), first);
  assert.throws(() => failedPassword(first, { ...attempt, fingerprint: proof() }, config.pepper, '192.0.2.200', now), errorIs(400, 'INVALID_DATA'));
  const clean = successfulPassword({ ...first, verifier: { salt: proof(), hash: proof() } });
  assert.equal(clean.failures, 0);
  assert.equal(clean.verifier, undefined);
  assert.equal(clean.failureEvidence, undefined);
});

test('operator review projects metadata and restores access without changing encryption context or reissuing sessions', async () => {
  const repository = new MemoryRepository(), original = account();
  const ledger = { id: 'ledger', ownerId: original.ownerId, epoch: original.epoch, revision: original.revision, payload: encrypted() };
  const archived = archive(original);
  await repository.commit(original.ownerId, null, archived, ledger);
  const review = new AccountReviewService(repository, () => now + 50_000);
  const [listed] = await review.list();
  assert.deepEqual(listed, archiveProjection(archived));
  assert.deepEqual(Object.keys(listed).sort(), ['accountId', 'archiveId', 'archivedAt', 'assessment', 'failedAttempts', 'signals', 'status', 'version']);
  for (const privateValue of [original.credentials.salt, original.credentials.verifier.hash, original.credentials.wrappedKey.data, ledger.payload.data]) assert.ok(!JSON.stringify(listed).includes(privateValue));
  await assert.rejects(review.reopen({ accountId: original.ownerId, archiveId: randomUUID(), expectedVersion: listed.version, resolution: 'user-error' }), errorIs(404, 'ARCHIVE_NOT_FOUND'));
  await assert.rejects(review.reopen({ accountId: original.ownerId, archiveId: listed.archiveId, expectedVersion: listed.version - 1, resolution: 'user-error' }), errorIs(409, 'REVISION_CONFLICT'));
  const reopened = await review.reopen({ accountId: original.ownerId, archiveId: listed.archiveId, expectedVersion: listed.version, resolution: 'user-error' });
  assert.equal(reopened.status, 'reopened');
  assert.equal(reopened.resolution, 'user-error');
  assert.equal(reopened.reviewedAt, new Date(now + 50_000).toISOString());
  const saved = await repository.read(original.ownerId);
  assert.equal(saved.access.state, 'locked');
  assert.equal(saved.access.epoch, original.epoch);
  assert.equal(saved.access.revision, original.revision);
  assert.deepEqual(saved.access.credentials, original.credentials);
  assert.deepEqual(saved.ledger, ledger);
  assert.equal(saved.access.failures, 0);
  assert.deepEqual(saved.access.badAttempts, []);
  assert.deepEqual(saved.access.grants, []);
  assert.deepEqual(saved.access.sessions, []);
  assert.equal(saved.access.archive.notificationPending, true);
  await assert.rejects(review.reopen({ accountId: original.ownerId, archiveId: listed.archiveId, expectedVersion: listed.version, resolution: 'security-reviewed' }), errorIs(409, 'REVISION_CONFLICT'));
});

test('review restores an account archived before setup to its prior new state', async () => {
  const repository = new MemoryRepository(), original = { ...account(), state: 'new', revision: 0 };
  const archived = archive(original);
  await repository.commit(original.ownerId, null, archived, undefined);
  const review = new AccountReviewService(repository, () => now);
  await review.reopen({ accountId: original.ownerId, archiveId: archived.archive.id, expectedVersion: archived.version, resolution: 'security-reviewed' });
  const saved = await repository.read(original.ownerId);
  assert.equal(saved.access.state, 'new');
  assert.equal(saved.access.epoch, original.epoch);
  assert.equal(saved.ledger, null);
});

test('notification acknowledgement compares archive ID and status across reopening and repeated archives', async () => {
  const repository = new MemoryRepository(), original = archive(account());
  await repository.commit(original.ownerId, null, original, undefined);
  const review = new AccountReviewService(repository, () => now);
  assert.equal(await review.markArchiveNotified(original.ownerId, randomUUID(), 'archived'), false);
  assert.equal(await review.markArchiveNotified(original.ownerId, original.archive.id, 'reopened'), false);
  assert.equal(await review.markArchiveNotified(original.ownerId, original.archive.id, 'archived'), true);
  let current = (await repository.read(original.ownerId)).access;
  assert.equal(current.archive.notificationPending, false);
  await review.reopen({ accountId: original.ownerId, archiveId: current.archive.id, expectedVersion: current.version, resolution: 'security-reviewed' });
  assert.equal(await review.markArchiveNotified(original.ownerId, original.archive.id, 'archived'), false);
  assert.equal((await repository.read(original.ownerId)).access.archive.notificationPending, true);
  assert.equal(await review.markArchiveNotified(original.ownerId, original.archive.id, 'reopened'), true);
  assert.equal((await repository.read(original.ownerId)).access.archive.notificationPending, false);
  const snapshot = await repository.read(original.ownerId);
  current = archive(snapshot.access);
  assert.notEqual(current.archive.id, original.archive.id);
  await repository.commit(original.ownerId, snapshot.etag, current, undefined);
  assert.equal(await review.markArchiveNotified(original.ownerId, original.archive.id, 'reopened'), false);
  assert.equal((await repository.read(original.ownerId)).access.archive.notificationPending, true);
});

test('retired PIN failures cannot contribute to password archiving', () => {
  const legacy = { ...account(), verifier: { salt: proof(), hash: proof() }, failures: 2,
    badAttempts: [{ id: randomUUID(), fingerprint: proof() }],
    failureEvidence: { firstAt: new Date(now - 500).toISOString(), sourceTags: [proof()] } };
  const changed = fail(legacy, 'unavailable', now);
  assert.equal(changed.state, 'locked');
  assert.equal(changed.failures, 1);
  assert.equal(changed.verifier, undefined);
  assert.equal(changed.badAttempts.length, 1);
  assert.equal(changed.archive, undefined);
  assert.equal(changed.failureEvidence.firstAt, new Date(now).toISOString());
  assert.deepEqual(changed.failureEvidence.sourceTags, []);
});
