import { randomUUID } from 'node:crypto';
import { MAX_FAILED_PASSWORDS } from '../../shared/contracts.js';
import { ApiError, type AccessRecord, type ArchiveAccountRecord, type ArchiveResolution, type ArchiveSignal, type FailureEvidence, type Repository } from './types.js';
import { base64url, constantEqual, keyedHash } from './security.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function passwordAttempt(input: { proof?: unknown; attemptId?: unknown }, pepper: string): { proof: string; id: string; fingerprint: string } {
  if (!base64url(input.proof, 32) || typeof input.attemptId !== 'string' || !uuid.test(input.attemptId)) throw new ApiError(400, 'INVALID_DATA');
  const id = input.attemptId.toLowerCase();
  return { proof: input.proof, id, fingerprint: keyedHash(pepper, 'password-attempt', id + '\0' + input.proof) };
}
export function requireNotArchived(access: AccessRecord | null): void {
  if (access?.state === 'archived') throw new ApiError(423, 'ACCOUNT_ARCHIVED');
}
/** Only HMAC source tags enter evidence. The caller supplies a trusted source or "unavailable". */
function evidence(access: AccessRecord, pepper: string, source: string, now: number): FailureEvidence {
  const previous = access.failureEvidence;
  const known = source !== 'unavailable' && source.trim().length > 0;
  const tags = [...(previous?.sourceTags ?? [])];
  if (known) {
    const tag = keyedHash(pepper, 'archive-source', source);
    if (!tags.includes(tag)) tags.push(tag);
  }
  return { firstAt: previous?.firstAt ?? new Date(now).toISOString(), lastAt: new Date(now).toISOString(),
    sourceTags: tags.slice(0, 3), ...(previous?.previousArchiveAt ? { previousArchiveAt: previous.previousArchiveAt } : {}),
    ...(!known || previous?.unknownSource ? { unknownSource: true as const } : {}) };
}
/** Called inside the account CAS loop. Committing this result never mutates the encrypted ledger. */
export function failedPassword(access: AccessRecord, attempt: { id: string; fingerprint: string }, pepper: string, source: string, now: number): AccessRecord {
  requireNotArchived(access);
  const legacy = !!access.verifier;
  const previous = legacy ? undefined : access.badAttempts?.find(item => item.id === attempt.id);
  if (previous) {
    if (!constantEqual(previous.fingerprint, attempt.fingerprint)) throw new ApiError(400, 'INVALID_DATA');
    return access;
  }
  // The retired PIN counter cannot contribute to password failures.
  const failures = (legacy ? 0 : access.failures ?? 0) + 1;
  const { verifier: _legacyPin, ...clean } = access;
  const failureEvidence = evidence(legacy ? { ...clean, failureEvidence: undefined } : clean, pepper, source, now);
  const updated: AccessRecord = { ...clean, failures, failureEvidence, version: access.version + 1,
    badAttempts: [...(legacy ? [] : access.badAttempts ?? []), { id: attempt.id, fingerprint: attempt.fingerprint }].slice(-64) };
  if (failures < MAX_FAILED_PASSWORDS) return updated;
  const signals: ArchiveSignal[] = [];
  if ((failureEvidence.sourceTags?.length ?? 0) > 1) signals.push('multiple-sources');
  const previousArchive = Date.parse(failureEvidence.previousArchiveAt ?? '');
  if (Number.isFinite(previousArchive) && now >= previousArchive && now - previousArchive <= 86_400_000) signals.push('repeat-archive-within-24h');
  const firstAt = Date.parse(failureEvidence.firstAt!);
  if (now >= firstAt && now - firstAt <= 5_000) signals.push('rapid-failures');
  const suspected = signals.length > 0;
  if (failureEvidence.unknownSource) signals.push('unknown-source');
  const singleKnown = !failureEvidence.unknownSource && failureEvidence.sourceTags?.length === 1;
  if (singleKnown) signals.push('single-known-source');
  const priorState = access.state === 'new' ? 'new' : 'locked';
  return { ...updated, state: 'archived', failures: MAX_FAILED_PASSWORDS, sessions: [], grants: [],
    archive: { id: randomUUID(), archivedAt: new Date(now).toISOString(), priorState,
      assessment: suspected ? 'suspected-attack' : singleKnown ? 'possible-user-error' : 'undetermined',
      signals, failedAttempts: 3, notificationPending: true, status: 'archived' } };
}
/** A successful password clears consecutive failures and any obsolete PIN verifier. */
export function successfulPassword(access: AccessRecord): AccessRecord {
  const { verifier: _legacyPin, failureEvidence, ...clean } = access;
  const previousArchiveAt = access.archive?.archivedAt ?? failureEvidence?.previousArchiveAt;
  return { ...clean, failures: 0, ...(previousArchiveAt ? { failureEvidence: { previousArchiveAt } } : {}) };
}
export function archiveProjection(access: AccessRecord): ArchiveAccountRecord {
  const archive = access.archive;
  if (!archive) throw new ApiError(404, 'ARCHIVE_NOT_FOUND');
  return { accountId: access.ownerId, archiveId: archive.id, archivedAt: archive.archivedAt,
    status: archive.status, assessment: archive.assessment, signals: [...archive.signals],
    failedAttempts: archive.failedAttempts, version: access.version,
    ...(archive.reviewedAt ? { reviewedAt: archive.reviewedAt } : {}),
    ...(archive.resolution ? { resolution: archive.resolution } : {}) };
}

/** Operator interface: returns archive metadata, never credentials, source tags or ciphertext. */
export class AccountReviewService {
  constructor(private readonly repository: Repository, private readonly now: () => number = Date.now) {}
  list(pendingOnly = false): Promise<ArchiveAccountRecord[]> { return this.repository.listArchives(pendingOnly); }
  async reopen(input: { accountId?: unknown; archiveId?: unknown; expectedVersion?: unknown; resolution?: unknown }): Promise<ArchiveAccountRecord> {
    if (!base64url(input.accountId, 32) || typeof input.archiveId !== 'string' || !uuid.test(input.archiveId) ||
        !Number.isSafeInteger(input.expectedVersion) || Number(input.expectedVersion) < 1 ||
        (input.resolution !== 'user-error' && input.resolution !== 'security-reviewed')) throw new ApiError(400, 'INVALID_DATA');
    const snapshot = await this.repository.read(input.accountId, false), access = snapshot.access;
    if (!access?.archive || access.archive.id !== input.archiveId) throw new ApiError(404, 'ARCHIVE_NOT_FOUND');
    if (access.version !== input.expectedVersion || access.state !== 'archived' || access.archive.status !== 'archived') throw new ApiError(409, 'REVISION_CONFLICT');
    const { verifier: _legacyPin, ...clean } = access;
    const updated: AccessRecord = { ...clean, state: access.archive.priorState, version: access.version + 1,
      failures: 0, badAttempts: [], sessions: [], grants: [], failureEvidence: { previousArchiveAt: access.archive.archivedAt },
      archive: { ...access.archive, status: 'reopened', reviewedAt: new Date(this.now()).toISOString(),
        resolution: input.resolution as ArchiveResolution, notificationPending: true } };
    if (!await this.repository.commit(input.accountId, snapshot.etag, updated, undefined)) throw new ApiError(409, 'REVISION_CONFLICT');
    return archiveProjection(updated);
  }
  async markArchiveNotified(accountId: string, archiveId: string, status: 'archived' | 'reopened'): Promise<boolean> {
    for (let retry = 0; retry < 32; retry++) {
      const snapshot = await this.repository.read(accountId, false), access = snapshot.access;
      if (!access?.archive || access.archive.id !== archiveId || access.archive.status !== status) return false;
      if (!access.archive.notificationPending) return true;
      const updated = { ...access, version: access.version + 1, archive: { ...access.archive, notificationPending: false } };
      if (await this.repository.commit(accountId, snapshot.etag, updated, undefined)) return true;
    }
    throw new ApiError(503, 'UNAVAILABLE');
  }
}
