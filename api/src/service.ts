import { randomBytes } from 'node:crypto';
import { type AccountStatus, type UnlockResponse } from '../../shared/contracts.js';
import { failedPassword, passwordAttempt, successfulPassword } from './account-security.js';
import type { CipherBlob, EncryptedBudgetEnvelope } from '../../shared/cloud.js';
import { ApiError, type AccessRecord, type Grant, type Identity, type Repository, type Snapshot } from './types.js';
import { base64url, cipher, constantEqual, counter, derive, digest, keyedHash, requireSession, serverSecret } from './security.js';

export class BudgetService {
  constructor(private readonly repository: Repository, private readonly now: () => number = Date.now,
    private readonly attemptKey: string = serverSecret(process.env.AUTH_PEPPER)) {}
  private proofSecret(value: string) { return keyedHash(this.attemptKey, 'proof', value); }
  private authenticated(snapshot: Snapshot, identity: Identity): AccessRecord {
    return requireSession(snapshot.access, identity, this.now());
  }
  private active(snapshot: Snapshot, identity: Identity): AccessRecord {
    const access = this.authenticated(snapshot, identity);
    if (access.state !== 'locked') throw new ApiError(409, 'SETUP_REQUIRED');
    return access;
  }
  async status(identity: Identity): Promise<AccountStatus & { revision: number }> {
    const access = this.authenticated(await this.repository.read(identity.ownerId, false), identity);
    return { state: access.state, epoch: access.epoch, accountId: identity.ownerId, revision: access.revision };
  }
  private requireGrant(access: AccessRecord, identity: Identity, token: string | undefined, fresh = false): Grant {
    if (!base64url(token, 32)) throw new ApiError(423, 'LOCKED');
    const candidate = digest(token), now = this.now();
    const grant = access.grants?.find(item => constantEqual(item.hash, candidate)
      && constantEqual(item.sessionHash, identity.sessionHash) && item.expiresAt > now
      && item.issuedAt <= now + 30_000 && (!fresh || now - item.issuedAt <= 60_000));
    if (!grant) throw new ApiError(423, 'LOCKED');
    return grant;
  }
  private newGrant(access: AccessRecord, identity: Identity): { access: AccessRecord; response: UnlockResponse } {
    const token = randomBytes(32).toString('base64url'), issuedAt = this.now(), expiresAt = issuedAt + 600_000;
    const grants = (access.grants ?? []).filter(item => item.expiresAt > issuedAt).slice(-15);
    grants.push({ hash: digest(token), sessionHash: identity.sessionHash, issuedAt, expiresAt });
    return { access: { ...access, grants, version: access.version + 1 },
      response: { epoch: access.epoch, unlockToken: token, expiresAt: new Date(expiresAt).toISOString() } };
  }
  private async work(identity: Identity) {
    const now = this.now();
    if (!await this.repository.consumeRate(digest('password-work:' + identity.ownerId), 20, 60_000, now) ||
        !await this.repository.consumeRate('global-password-work', 120, 60_000, now)) throw new ApiError(429, 'RATE_LIMITED');
  }
  async setup(identity: Identity, input: { proof?: unknown; attemptId?: unknown; expectedEpoch?: unknown; startEmpty?: unknown; payload?: unknown }, source = 'unavailable'): Promise<UnlockResponse> {
    counter(input.expectedEpoch);
    if (input.startEmpty !== true) throw new ApiError(400, 'INVALID_DATA');
    const payload = cipher(input.payload);
    return this.authorize(identity, input, source, { expectedEpoch: input.expectedEpoch, payload });
  }
  async unlock(identity: Identity, input: { proof?: unknown; attemptId?: unknown }, source = 'unavailable'): Promise<UnlockResponse> {
    return this.authorize(identity, input, source);
  }
  private async authorize(identity: Identity, input: { proof?: unknown; attemptId?: unknown }, source: string,
    setup?: { expectedEpoch: number; payload: CipherBlob }): Promise<UnlockResponse> {
    const attempt = passwordAttempt(input, this.attemptKey);
    let permitted = false;
    let computed: { salt: string; hash: string } | undefined;
    for (let retry = 0; retry < 32; retry++) {
      const snapshot = await this.repository.read(identity.ownerId, false);
      const access = setup ? this.authenticated(snapshot, identity) : this.active(snapshot, identity);
      if (setup) {
        if (access.state !== 'new') throw new ApiError(409, 'REVISION_CONFLICT');
        if (access.epoch !== setup.expectedEpoch) throw new ApiError(409, 'STALE_EPOCH');
      }
      const previous = access.badAttempts?.find(item => item.id === attempt.id);
      if (previous) {
        if (!constantEqual(previous.fingerprint, attempt.fingerprint)) throw new ApiError(400, 'INVALID_DATA');
        throw new ApiError(401, 'INCORRECT_PASSWORD');
      }
      if (!permitted) { await this.work(identity); permitted = true; }
      const saved = access.credentials!.verifier;
      if (!computed || computed.salt !== saved.salt) computed = { salt: saved.salt, hash: await derive(this.proofSecret(attempt.proof), saved.salt) };
      if (constantEqual(computed.hash, saved.hash)) {
        const clean = successfulPassword(access);
        const updated: AccessRecord = setup ? { ...clean, state: 'locked', epoch: access.epoch + 1,
          revision: 0, grants: [] } : clean;
        const issued = this.newGrant(updated, identity);
        const ledger = setup ? { id: 'ledger' as const, ownerId: identity.ownerId, epoch: updated.epoch, revision: 0, payload: setup.payload } : undefined;
        if (await this.repository.commit(identity.ownerId, snapshot.etag, issued.access, ledger)) return issued.response;
      } else {
        const updated = failedPassword(access, attempt, this.attemptKey, source, this.now());
        if (await this.repository.commit(identity.ownerId, snapshot.etag, updated, undefined)) {
          throw updated.state === 'archived' ? new ApiError(423, 'ACCOUNT_ARCHIVED') : new ApiError(401, 'INCORRECT_PASSWORD');
        }
      }
    }
    throw new ApiError(503, 'UNAVAILABLE');
  }
  private tombstone(access: AccessRecord): AccessRecord {
    // Manual erasure removes credentials, wrapped keys, sessions and ciphertext.
    return { id: 'access', ownerId: access.ownerId, state: 'erased', epoch: access.epoch + 1,
      version: access.version + 1, revision: 0 };
  }
  async budget(identity: Identity, token?: string): Promise<EncryptedBudgetEnvelope> {
    for (let retry = 0; retry < 8; retry++) {
      const first = await this.repository.read(identity.ownerId), access = this.active(first, identity);
      this.requireGrant(access, identity, token);
      if (!first.ledger || first.ledger.epoch !== access.epoch || first.ledger.revision !== access.revision) throw new ApiError(503, 'UNAVAILABLE');
      const after = await this.repository.read(identity.ownerId, false), current = this.active(after, identity);
      this.requireGrant(current, identity, token);
      if (first.etag !== after.etag) continue;
      return { epoch: access.epoch, revision: first.ledger.revision, payload: cipher(first.ledger.payload) };
    }
    throw new ApiError(503, 'UNAVAILABLE');
  }
  async save(identity: Identity, token: string | undefined,
    input: { epoch?: unknown; revision?: unknown; payload?: unknown }): Promise<{ epoch: number; revision: number }> {
    counter(input.epoch); counter(input.revision); const payload = cipher(input.payload);
    for (let retry = 0; retry < 32; retry++) {
      const snapshot = await this.repository.read(identity.ownerId), access = this.active(snapshot, identity);
      this.requireGrant(access, identity, token);
      if (input.epoch !== access.epoch) throw new ApiError(409, 'STALE_EPOCH');
      if (!snapshot.ledger || snapshot.ledger.epoch !== access.epoch || snapshot.ledger.revision !== access.revision) throw new ApiError(503, 'UNAVAILABLE');
      if (input.revision !== access.revision) throw new ApiError(409, 'REVISION_CONFLICT');
      const revision = access.revision + 1, updated = { ...access, revision, version: access.version + 1 };
      if (await this.repository.commit(identity.ownerId, snapshot.etag, updated,
        { id: 'ledger', ownerId: identity.ownerId, epoch: access.epoch, revision, payload })) return { epoch: access.epoch, revision };
    }
    throw new ApiError(503, 'UNAVAILABLE');
  }
  async lock(identity: Identity, token?: string): Promise<void> {
    if (!token) return;
    for (let retry = 0; retry < 32; retry++) {
      const snapshot = await this.repository.read(identity.ownerId, false), access = this.authenticated(snapshot, identity);
      const updated = { ...access, version: access.version + 1, grants: (access.grants ?? []).filter(item =>
        !(constantEqual(item.hash, digest(token)) && constantEqual(item.sessionHash, identity.sessionHash))) };
      if (await this.repository.commit(identity.ownerId, snapshot.etag, updated, undefined)) return;
    }
    throw new ApiError(503, 'UNAVAILABLE');
  }
  /** Retired route retained only to fail closed during rolling deployments. */
  async changePin(_identity: Identity, _token: string | undefined, _input: { newPin?: unknown }): Promise<UnlockResponse> {
    throw new ApiError(404, 'NOT_FOUND');
  }
  async erase(identity: Identity, token: string | undefined, epoch: unknown): Promise<AccountStatus> {
    counter(epoch);
    for (let retry = 0; retry < 32; retry++) {
      const snapshot = await this.repository.read(identity.ownerId), access = this.active(snapshot, identity);
      this.requireGrant(access, identity, token);
      if (access.epoch !== epoch) throw new ApiError(409, 'STALE_EPOCH');
      const erased = this.tombstone(access);
      if (await this.repository.commit(identity.ownerId, snapshot.etag, erased, snapshot.ledger ? null : undefined)) {
        return { state: 'erased', epoch: erased.epoch, accountId: identity.ownerId };
      }
    }
    throw new ApiError(503, 'UNAVAILABLE');
  }
}
