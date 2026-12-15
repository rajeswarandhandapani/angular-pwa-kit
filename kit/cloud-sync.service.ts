// Shared Angular Signal service coordinating multi-user cloud auth, strict local isolation, debounced sync, and E2EE unlock state.

import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import {
  CloudSyncError,
  DEFAULT_SYNC_API_URL,
  changeCloudPassword,
  computeNextSyncCursor,
  computeRemainingDirtyChunks,
  createAdminInvite,
  deleteCloudAppBackup,
  fetchCloudMe,
  filterChunksToPush,
  formatGreeting,
  listAdminUsers,
  loginToCloud,
  logoutAllCloudSessions,
  normalizeApiUrl,
  pullCloudChunks,
  pushCloudChunks,
  reconcileLocalOwnerAction,
  refreshCloudSession,
  registerWithInvite,
  resetPasswordWithCode,
  revokeAdminInvite,
  updateAdminUser,
  updateCloudProfile,
  type AdminDirectoryResponse,
  type AdminUserRecord,
  type CloudSession,
  type CloudSyncAdapter,
  type CloudUserRole,
  type CreatedInviteResponse,
  type OutgoingSyncChunk,
  type PulledChunk,
} from './cloud-sync';
import { decryptJson, encryptJson } from './crypto';

export type CloudSyncStatus = 'idle' | 'syncing' | 'synced' | 'offline' | 'error' | 'locked';

interface AppSyncMeta {
  cursor: number;
  lastSyncedAt: string | null;
  dirtyChunks: string[];
  initialized: boolean;
}

const SESSION_STORAGE_KEY = 'pwa-kit-cloud-session-v1';
const META_KEY_PREFIX = 'pwa-kit-cloud-meta:';
const E2EE_CHECK_PREFIX = 'pwa-kit-e2ee-check:';
const LOCAL_OWNER_PREFIX = 'pwa-kit-local-owner:';
const DEBOUNCE_MS = 1000;
const POLL_INTERVAL_MS = 30_000;
const REFRESH_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

const emptyMeta = (): AppSyncMeta => ({
  cursor: 0,
  lastSyncedAt: null,
  dirtyChunks: [],
  initialized: false,
});

@Injectable({ providedIn: 'root' })
export class CloudSyncService {
  private readonly destroyRef = inject(DestroyRef);

  private adapter: CloudSyncAdapter | null = null;
  private encryptionPassphrase: string | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private syncingInFlight = false;
  private inFlightSync: Promise<boolean> | null = null;
  private syncQueued = false;
  private queuedSyncFull = false;
  private dirtySeq = 0;
  private readonly dirtyChunkSeq = new Map<string, number>();
  private listenersAttached = false;
  private profileSyncedForToken: string | null = null;

  private readonly nowHour = signal(new Date().getHours());

  readonly configured = signal(false);
  readonly switchingAccount = signal(false);
  readonly session = signal<CloudSession | null>(this.readSession());
  readonly signedIn = computed(() => this.session() !== null);
  readonly userId = computed(() => this.session()?.userId ?? null);
  readonly displayName = computed(
    () => this.session()?.displayName || this.session()?.userId || null,
  );
  readonly role = computed<CloudUserRole>(() => this.session()?.role ?? 'user');
  readonly isAdmin = computed(() => this.role() === 'admin');
  readonly greeting = computed(() =>
    formatGreeting(this.displayName(), new Date(2000, 0, 1, this.nowHour())),
  );
  readonly apiUrl = signal(this.session()?.apiUrl ?? DEFAULT_SYNC_API_URL);
  readonly status = signal<CloudSyncStatus>('idle');
  readonly hasPending = signal(false);
  readonly lastSyncedAt = signal<string | null>(null);
  readonly lastError = signal<string | null>(null);
  readonly requireEncryption = signal(false);
  readonly encryptionUnlocked = signal(false);

  private readonly onOnline = (): void => {
    if (this.signedIn()) void this.syncNow({ silent: true });
  };

  private readonly onVisibility = (): void => {
    this.nowHour.set(new Date().getHours());
    if (typeof document === 'undefined' || !this.signedIn()) return;
    if (document.visibilityState === 'visible') {
      void this.syncNow({ silent: true });
    } else if (document.visibilityState === 'hidden') {
      this.flushIfDirty(true);
    }
  };

  private readonly onPageHide = (): void => {
    if (this.signedIn()) {
      this.flushIfDirty(true);
    }
  };

  private readonly onStorage = (event: StorageEvent): void => {
    if (event.key !== SESSION_STORAGE_KEY) return;
    void this.handleCrossTabSessionChange();
  };

  constructor() {
    this.destroyRef.onDestroy(() => {
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      if (this.pollTimer) clearInterval(this.pollTimer);
      if (this.listenersAttached && typeof window !== 'undefined' && typeof document !== 'undefined') {
        window.removeEventListener('online', this.onOnline);
        window.removeEventListener('pagehide', this.onPageHide);
        window.removeEventListener('storage', this.onStorage);
        document.removeEventListener('visibilitychange', this.onVisibility);
      }
    });
  }

  async configure(adapter: CloudSyncAdapter, opts?: { apiUrl?: string }): Promise<void> {
    this.adapter = adapter;
    this.configured.set(true);
    this.nowHour.set(new Date().getHours());
    this.requireEncryption.set(Boolean(adapter.requireEncryption));

    if (opts?.apiUrl) {
      this.apiUrl.set(normalizeApiUrl(opts.apiUrl));
    } else if (this.session()?.apiUrl) {
      this.apiUrl.set(this.session()!.apiUrl);
    }

    this.lastError.set(null);
    this.attachListeners();

    const sess = this.session();
    const { forceFullPull } = await this.reconcileLocalOwner(sess?.userId ?? null);

    const meta = this.readMeta(adapter.appId);
    this.lastSyncedAt.set(meta.lastSyncedAt);
    this.hasPending.set(meta.dirtyChunks.length > 0);

    if (!sess) {
      this.status.set('idle');
      return;
    }

    if (this.requireEncryption() && !this.encryptionPassphrase) {
      this.status.set('locked');
      return;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.status.set('offline');
      return;
    }

    void this.syncNow({ full: forceFullPull });
  }

  async signIn(
    userId: string,
    password: string,
    opts?: { apiUrl?: string; encryptionPassphrase?: string },
  ): Promise<boolean> {
    if (this.requireEncryption() && !opts?.encryptionPassphrase?.trim()) {
      this.lastError.set('Encryption passphrase is required for this app.');
      this.status.set('error');
      return false;
    }

    const targetUrl = normalizeApiUrl(opts?.apiUrl || this.apiUrl() || DEFAULT_SYNC_API_URL);
    this.lastError.set(null);

    try {
      const nextSession = await loginToCloud(targetUrl, userId, password);
      return await this.activateSession(nextSession, opts?.encryptionPassphrase);
    } catch (err) {
      this.lastError.set(err instanceof Error ? err.message : 'Sign-in failed.');
      this.status.set('error');
      return false;
    }
  }

  async registerAccount(params: {
    inviteCode: string;
    userId: string;
    displayName?: string;
    password: string;
    apiUrl?: string;
    encryptionPassphrase?: string;
  }): Promise<boolean> {
    if (this.requireEncryption() && !params.encryptionPassphrase?.trim()) {
      this.lastError.set('Encryption passphrase is required for this app.');
      this.status.set('error');
      return false;
    }

    const targetUrl = normalizeApiUrl(params.apiUrl || this.apiUrl() || DEFAULT_SYNC_API_URL);
    this.lastError.set(null);

    try {
      const nextSession = await registerWithInvite(targetUrl, {
        inviteCode: params.inviteCode,
        userId: params.userId,
        displayName: params.displayName,
        password: params.password,
      });
      return await this.activateSession(nextSession, params.encryptionPassphrase);
    } catch (err) {
      this.lastError.set(err instanceof Error ? err.message : 'Registration failed.');
      this.status.set('error');
      return false;
    }
  }

  async resetPassword(params: {
    code: string;
    userId: string;
    newPassword: string;
    apiUrl?: string;
    encryptionPassphrase?: string;
  }): Promise<boolean> {
    if (this.requireEncryption() && !params.encryptionPassphrase?.trim()) {
      this.lastError.set('Encryption passphrase is required for this app.');
      this.status.set('error');
      return false;
    }

    const targetUrl = normalizeApiUrl(params.apiUrl || this.apiUrl() || DEFAULT_SYNC_API_URL);
    this.lastError.set(null);

    try {
      const nextSession = await resetPasswordWithCode(targetUrl, {
        code: params.code,
        userId: params.userId,
        newPassword: params.newPassword,
      });
      return await this.activateSession(nextSession, params.encryptionPassphrase);
    } catch (err) {
      this.lastError.set(err instanceof Error ? err.message : 'Password reset failed.');
      this.status.set('error');
      return false;
    }
  }

  async updateDisplayName(displayName: string): Promise<boolean> {
    const sess = this.session();
    if (!sess) return false;
    this.lastError.set(null);

    try {
      const profile = await updateCloudProfile(sess, { displayName });
      this.saveSession({
        ...sess,
        displayName: profile.displayName,
        role: profile.role,
      });
      return true;
    } catch (err) {
      if (err instanceof CloudSyncError && err.status === 401) {
        await this.signOut({ eraseLocal: false });
        this.lastError.set('Session expired. Please sign in again.');
      } else {
        this.lastError.set(err instanceof Error ? err.message : 'Could not update display name.');
      }
      return false;
    }
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<boolean> {
    const sess = this.session();
    if (!sess) return false;
    this.lastError.set(null);

    try {
      const refreshed = await changeCloudPassword(sess, currentPassword, newPassword);
      this.saveSession(refreshed);
      this.profileSyncedForToken = refreshed.token;
      return true;
    } catch (err) {
      if (err instanceof CloudSyncError && err.status === 401) {
        this.lastError.set(err.message || 'Current password is incorrect.');
      } else {
        this.lastError.set(err instanceof Error ? err.message : 'Could not change password.');
      }
      return false;
    }
  }

  async signOutAllDevices(): Promise<void> {
    const sess = this.session();
    if (sess) {
      const online = typeof navigator === 'undefined' || navigator.onLine;
      const unlocked = !this.requireEncryption() || Boolean(this.encryptionPassphrase);
      if (online && unlocked && this.hasUnsyncedChanges()) {
        await this.syncNow().catch(() => false);
      }
      await logoutAllCloudSessions(sess).catch(() => {});
    }
    await this.signOut({ eraseLocal: true, skipFlush: true });
  }

  async adminListDirectory(): Promise<AdminDirectoryResponse | null> {
    const sess = this.session();
    if (!sess || !this.isAdmin()) return null;
    try {
      return await listAdminUsers(sess);
    } catch (err) {
      this.handleAccountActionError(err, 'Could not load users.');
      return null;
    }
  }

  async adminCreateInvite(payload: {
    purpose?: 'register' | 'reset';
    suggestedUserId?: string;
    displayName?: string;
    role?: CloudUserRole;
    expiresInHours?: number;
  }): Promise<CreatedInviteResponse | null> {
    const sess = this.session();
    if (!sess || !this.isAdmin()) return null;
    try {
      return await createAdminInvite(sess, payload);
    } catch (err) {
      this.handleAccountActionError(err, 'Could not create invite code.');
      return null;
    }
  }

  async adminRevokeInvite(codeHash: string): Promise<boolean> {
    const sess = this.session();
    if (!sess || !this.isAdmin()) return false;
    try {
      await revokeAdminInvite(sess, codeHash);
      return true;
    } catch (err) {
      this.handleAccountActionError(err, 'Could not revoke invite.');
      return false;
    }
  }

  async adminUpdateUser(
    targetUserId: string,
    patch: {
      disabled?: boolean;
      role?: CloudUserRole;
      displayName?: string;
      revokeSessions?: boolean;
    },
  ): Promise<AdminUserRecord | null> {
    const sess = this.session();
    if (!sess || !this.isAdmin()) return null;
    try {
      return await updateAdminUser(sess, targetUserId, patch);
    } catch (err) {
      this.handleAccountActionError(err, 'Could not update user.');
      return null;
    }
  }

  async unlockEncryption(passphrase: string): Promise<boolean> {
    const trimmed = passphrase.trim();
    if (!trimmed) {
      this.lastError.set('Enter your encryption passphrase.');
      return false;
    }

    const appId = this.adapter?.appId;
    const verifier = appId ? this.readE2eeCheck(appId) : null;
    if (verifier) {
      try {
        await decryptJson(verifier, trimmed);
      } catch (err) {
        this.encryptionPassphrase = null;
        this.encryptionUnlocked.set(false);
        this.status.set('locked');
        this.lastError.set(
          err instanceof Error ? err.message : 'Wrong encryption passphrase.',
        );
        return false;
      }
    }

    this.encryptionPassphrase = trimmed;
    this.encryptionUnlocked.set(true);
    this.lastError.set(null);

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.status.set('offline');
      return true;
    }

    return this.syncNow({ full: true });
  }

  hasUnsyncedChanges(): boolean {
    if (!this.adapter) return false;
    return this.readMeta(this.adapter.appId).dirtyChunks.length > 0;
  }

  isSyncInFlight(): boolean {
    return this.syncingInFlight;
  }

  async signOut(opts: { eraseLocal?: boolean; skipFlush?: boolean } = {}): Promise<void> {
    const eraseLocal = opts.eraseLocal ?? true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.syncQueued = false;
    this.queuedSyncFull = false;

    const online = typeof navigator === 'undefined' || navigator.onLine;
    const unlocked = !this.requireEncryption() || Boolean(this.encryptionPassphrase);
    if (!opts.skipFlush && eraseLocal && this.signedIn() && online && unlocked) {
      if (this.inFlightSync) {
        await this.inFlightSync.catch(() => false);
      }
      if (this.signedIn() && this.hasUnsyncedChanges()) {
        await this.syncNow().catch(() => false);
      }
    }

    this.clearSession();
    this.profileSyncedForToken = null;
    this.encryptionPassphrase = null;
    this.encryptionUnlocked.set(false);

    if (this.adapter) {
      if (eraseLocal) {
        this.clearMeta(this.adapter.appId);
        this.clearE2eeCheck(this.adapter.appId);
        this.clearLocalOwner(this.adapter.appId);
        this.dirtyChunkSeq.clear();
      }
    }
    this.hasPending.set(false);
    this.lastSyncedAt.set(null);
    this.lastError.set(null);
    this.status.set('idle');

    if (eraseLocal && this.adapter?.clearLocalData) {
      await this.adapter.clearLocalData();
    }
  }

  markDirty(chunkIds: string | string[]): void {
    if (!this.adapter) return;
    const ids = (Array.isArray(chunkIds) ? chunkIds : [chunkIds]).filter(Boolean);
    if (!ids.length) return;

    const seq = ++this.dirtySeq;
    for (const id of ids) {
      this.dirtyChunkSeq.set(id, seq);
    }

    const meta = this.readMeta(this.adapter.appId);
    const set = new Set([...meta.dirtyChunks, ...ids]);
    meta.dirtyChunks = Array.from(set);
    this.writeMeta(this.adapter.appId, meta);
    this.hasPending.set(true);

    if (!this.signedIn()) return;
    if (this.requireEncryption() && !this.encryptionPassphrase) return;

    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.syncNow({ silent: true });
    }, DEBOUNCE_MS);
  }

  flushIfDirty(keepalive = false): void {
    if (!this.adapter || !this.signedIn()) return;
    if (this.requireEncryption() && !this.encryptionPassphrase) return;
    if (this.debounceTimer || this.hasUnsyncedChanges()) {
      if (this.debounceTimer) {
        clearTimeout(this.debounceTimer);
        this.debounceTimer = null;
      }
      void this.syncNow({ silent: true, keepalive });
    }
  }

  async syncNow(opts?: { full?: boolean; silent?: boolean; keepalive?: boolean }): Promise<boolean> {
    if (!this.adapter) return false;
    const sess = this.session();
    if (!sess) return false;

    if (this.requireEncryption() && !this.encryptionPassphrase) {
      this.status.set('locked');
      return false;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.status.set('offline');
      return false;
    }

    if (this.syncingInFlight) {
      this.syncQueued = true;
      if (opts?.full) this.queuedSyncFull = true;
      return this.inFlightSync ?? Promise.resolve(true);
    }

    this.syncingInFlight = true;
    if (!opts?.silent) {
      this.status.set('syncing');
    }
    this.lastError.set(null);

    const runPromise = (async (): Promise<boolean> => {
      let syncOk = false;
      let pulledCount = 0;
      let activeSession = sess;
      try {
        if (activeSession.expiresAt - Date.now() < REFRESH_WINDOW_MS) {
          try {
            activeSession = await refreshCloudSession(activeSession);
            if (this.session()?.token !== sess.token) return false;
            this.saveSession(activeSession);
            this.profileSyncedForToken = activeSession.token;
          } catch (err) {
            if (err instanceof CloudSyncError && err.status === 401) throw err;
          }
        } else if (
          this.profileSyncedForToken !== activeSession.token &&
          (!activeSession.displayName || !activeSession.role || opts?.full)
        ) {
          try {
            const me = await fetchCloudMe(activeSession);
            if (this.session()?.token !== activeSession.token) return false;
            activeSession = {
              ...activeSession,
              displayName: me.displayName,
              role: me.role,
            };
            this.saveSession(activeSession);
            this.profileSyncedForToken = activeSession.token;
          } catch (err) {
            if (err instanceof CloudSyncError && err.status === 401) throw err;
          }
        }

        const adapter = this.adapter;
        if (!adapter || this.session()?.token !== activeSession.token) return false;

        const appId = adapter.appId;
        const meta = this.readMeta(appId);
        const fullPull = Boolean(opts?.full) || !meta.initialized;
        const since = fullPull ? 0 : meta.cursor;

        const pulled = await pullCloudChunks(activeSession, appId, since);
        if (this.session()?.token !== activeSession.token) return false;
        pulledCount = pulled.chunks.length;
        if (pulled.chunks.length > 0 && opts?.silent) {
          this.status.set('syncing');
        }
        const decodedChunks: PulledChunk[] = [];

        for (const chunk of pulled.chunks) {
          if (chunk.deleted) {
            decodedChunks.push({
              chunkId: chunk.chunkId,
              data: null,
              updatedAt: chunk.updatedAt,
              deleted: true,
            });
            continue;
          }

          if (chunk.encrypted) {
            if (!this.encryptionPassphrase) {
              this.status.set('locked');
              this.lastError.set('Cloud backup is encrypted. Enter your passphrase to unlock.');
              return false;
            }
            try {
              const decrypted = await decryptJson(chunk.payload, this.encryptionPassphrase);
              decodedChunks.push({
                chunkId: chunk.chunkId,
                data: decrypted,
                updatedAt: chunk.updatedAt,
                deleted: false,
              });
            } catch (err) {
              this.encryptionPassphrase = null;
              this.encryptionUnlocked.set(false);
              this.status.set('locked');
              this.lastError.set(
                err instanceof Error ? err.message : 'Wrong encryption passphrase.',
              );
              return false;
            }
          } else {
            decodedChunks.push({
              chunkId: chunk.chunkId,
              data: JSON.parse(chunk.payload) as unknown,
              updatedAt: chunk.updatedAt,
              deleted: false,
            });
          }
        }

        if (this.session()?.token !== activeSession.token) return false;
        const localWins = decodedChunks.length > 0 ? await adapter.mergeChunks(decodedChunks) : [];
        if (this.session()?.token !== activeSession.token) return false;

        // Re-read dirtyChunks after pull/merge and snapshot dirtySeq before exportChunks()
        // so edits made while export/push is in flight are preserved for the next sync.
        const preExportMeta = this.readMeta(appId);
        const exportStartSeq = this.dirtySeq;
        const mustPushSet = new Set([...preExportMeta.dirtyChunks, ...localWins]);
        const pulledChunkIds = new Set(
          pulled.chunks.filter(c => !c.deleted).map(c => c.chunkId),
        );

        const rawExported = fullPull
          ? await adapter.exportChunks(undefined)
          : mustPushSet.size > 0
            ? await adapter.exportChunks(Array.from(mustPushSet))
            : [];

        const exported = filterChunksToPush({
          exported: rawExported,
          fullPull,
          pulledChunkIds,
          mustPushChunkIds: mustPushSet,
        });

        const shouldEncrypt = this.requireEncryption() || Boolean(this.encryptionPassphrase);
        if (exported.length > 0) {
          if (opts?.silent) {
            this.status.set('syncing');
          }
          const outgoing: OutgoingSyncChunk[] = [];
          for (const item of exported) {
            if (item.deleted) {
              outgoing.push({
                chunkId: item.chunkId,
                payload: '',
                encrypted: false,
                deleted: true,
              });
            } else if (shouldEncrypt && this.encryptionPassphrase) {
              outgoing.push({
                chunkId: item.chunkId,
                payload: await encryptJson(item.data, this.encryptionPassphrase),
                encrypted: true,
                deleted: false,
              });
            } else {
              outgoing.push({
                chunkId: item.chunkId,
                payload: JSON.stringify(item.data),
                encrypted: false,
                deleted: false,
              });
            }
          }

          if (this.session()?.token !== activeSession.token) return false;
          await pushCloudChunks(
            activeSession,
            appId,
            outgoing,
            fetch,
            { keepalive: opts?.keepalive },
          );
        }

        if (this.session()?.token !== activeSession.token) return false;

        const pushedSet = new Set(exported.map(c => c.chunkId));
        const latestMeta = this.readMeta(appId);
        const remainingDirty = computeRemainingDirtyChunks({
          latestDirtyChunks: latestMeta.dirtyChunks,
          attemptedChunkIds: mustPushSet,
          pushedChunkIds: pushedSet,
          dirtySeqByChunk: this.dirtyChunkSeq,
          exportStartSeq,
        });
        const nextCursor = computeNextSyncCursor({
          previousCursor: latestMeta.cursor,
          pulledCursor: pulled.cursor,
          fullPull,
        });
        const nextIso = new Date().toISOString();

        this.writeLocalOwner(appId, activeSession.userId);
        this.writeMeta(appId, {
          cursor: nextCursor,
          lastSyncedAt: nextIso,
          dirtyChunks: remainingDirty,
          initialized: true,
        });

        this.hasPending.set(remainingDirty.length > 0);
        if (remainingDirty.length > 0 && !this.debounceTimer) {
          this.syncQueued = true;
        }
        this.lastSyncedAt.set(nextIso);
        this.status.set('synced');
        this.lastError.set(null);
        if (this.requireEncryption() && this.encryptionPassphrase && !this.readE2eeCheck(appId)) {
          try {
            this.writeE2eeCheck(appId, await encryptJson({ v: 1 }, this.encryptionPassphrase));
          } catch { }
        }
        syncOk = true;
        return true;
      } catch (err) {
        if (err instanceof CloudSyncError && err.status === 401) {
          await this.signOut({ eraseLocal: false, skipFlush: true });
          this.lastError.set('Session expired. Please sign in again.');
          this.status.set('error');
          return false;
        }
        if (typeof navigator !== 'undefined' && !navigator.onLine) {
          this.status.set('offline');
          return false;
        }
        this.lastError.set(err instanceof Error ? err.message : 'Cloud sync failed.');
        this.status.set('error');
        return false;
      } finally {
        this.syncingInFlight = false;
        this.inFlightSync = null;
        if (this.session()?.token === activeSession.token && this.adapter?.onSyncSettled) {
          try {
            await this.adapter.onSyncSettled({ ok: syncOk, pulledCount });
          } catch { }
        }
        if (this.syncQueued) {
          const nextFull = this.queuedSyncFull;
          this.syncQueued = false;
          this.queuedSyncFull = false;
          void this.syncNow({ silent: true, full: nextFull });
        }
      }
    })();

    this.inFlightSync = runPromise;
    return runPromise;
  }

  async deleteCloudBackup(): Promise<boolean> {
    const sess = this.session();
    if (!this.adapter || !sess) return false;

    this.status.set('syncing');
    this.lastError.set(null);
    try {
      await deleteCloudAppBackup(sess, this.adapter.appId);
      this.writeMeta(this.adapter.appId, emptyMeta());
      this.clearE2eeCheck(this.adapter.appId);
      this.hasPending.set(false);
      this.lastSyncedAt.set(null);
      this.status.set('idle');
      return true;
    } catch (err) {
      if (err instanceof CloudSyncError && err.status === 401) {
        await this.signOut({ eraseLocal: false, skipFlush: true });
        this.lastError.set('Session expired. Please sign in again.');
      } else {
        this.lastError.set(err instanceof Error ? err.message : 'Could not delete cloud backup.');
      }
      this.status.set('error');
      return false;
    }
  }

  private async activateSession(
    nextSession: CloudSession,
    encryptionPassphrase?: string,
  ): Promise<boolean> {
    this.nowHour.set(new Date().getHours());
    this.apiUrl.set(nextSession.apiUrl);

    if (encryptionPassphrase) {
      this.encryptionPassphrase = encryptionPassphrase;
      this.encryptionUnlocked.set(true);
    } else {
      this.encryptionPassphrase = null;
      this.encryptionUnlocked.set(false);
    }

    if (this.adapter) {
      this.status.set('syncing');
      await this.reconcileLocalOwner(nextSession.userId);
      const meta = this.readMeta(this.adapter.appId);
      meta.initialized = false;
      this.writeMeta(this.adapter.appId, meta);
      this.saveSession(nextSession);
      this.profileSyncedForToken = nextSession.token;
      return await this.syncNow({ full: true });
    }

    this.saveSession(nextSession);
    this.profileSyncedForToken = nextSession.token;
    this.status.set('synced');
    return true;
  }

  private async reconcileLocalOwner(sessionUserId: string | null): Promise<{ forceFullPull: boolean }> {
    if (!this.adapter) return { forceFullPull: false };
    const appId = this.adapter.appId;
    const meta = this.readMeta(appId);
    const decision = reconcileLocalOwnerAction({
      sessionUserId,
      localOwner: this.readLocalOwner(appId),
      metaInitialized: meta.initialized,
      allowAnonymousMerge: Boolean(this.adapter.allowAnonymousMerge),
    });

    if (decision.clearLocal) {
      this.switchingAccount.set(true);
      try {
        this.clearMeta(appId);
        this.clearE2eeCheck(appId);
        this.dirtyChunkSeq.clear();
        this.hasPending.set(false);
        this.lastSyncedAt.set(null);
        if (this.adapter.clearLocalData) {
          await this.adapter.clearLocalData();
        }
      } finally {
        this.switchingAccount.set(false);
      }
    }

    if (decision.nextOwner) {
      this.writeLocalOwner(appId, decision.nextOwner);
    } else {
      this.clearLocalOwner(appId);
    }

    return { forceFullPull: decision.forceFullPull };
  }

  private async handleCrossTabSessionChange(): Promise<void> {
    const prevUser = this.session()?.userId ?? null;
    const nextSession = this.readSession();
    const nextUser = nextSession?.userId ?? null;

    this.session.set(nextSession);
    if (nextSession?.apiUrl) {
      this.apiUrl.set(nextSession.apiUrl);
    }

    if (prevUser === nextUser) {
      return;
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.syncQueued = false;
    this.queuedSyncFull = false;
    this.profileSyncedForToken = null;
    this.encryptionPassphrase = null;
    this.encryptionUnlocked.set(false);
    this.lastError.set(null);

    const { forceFullPull } = await this.reconcileLocalOwner(nextUser);

    if (!nextSession) {
      this.status.set('idle');
      return;
    }

    if (this.requireEncryption()) {
      this.status.set('locked');
      return;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.status.set('offline');
      return;
    }

    void this.syncNow({ full: forceFullPull || true });
  }

  private handleAccountActionError(err: unknown, fallback: string): void {
    if (err instanceof CloudSyncError && err.status === 401) {
      void this.signOut({ eraseLocal: false, skipFlush: true });
      this.lastError.set('Session expired. Please sign in again.');
    } else {
      this.lastError.set(err instanceof Error ? err.message : fallback);
    }
  }

  private attachListeners(): void {
    if (this.listenersAttached || typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    this.listenersAttached = true;
    window.addEventListener('online', this.onOnline);
    window.addEventListener('pagehide', this.onPageHide);
    window.addEventListener('storage', this.onStorage);
    document.addEventListener('visibilitychange', this.onVisibility);
    this.pollTimer = setInterval(() => {
      if (!this.signedIn() || !this.adapter || this.syncingInFlight) return;
      if (this.requireEncryption() && !this.encryptionPassphrase) return;
      if (typeof navigator !== 'undefined' && !navigator.onLine) return;
      if (document.visibilityState !== 'visible') return;
      void this.syncNow({ silent: true });
    }, POLL_INTERVAL_MS);
  }

  private readSession(): CloudSession | null {
    try {
      const raw = localStorage.getItem(SESSION_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<CloudSession>;
      if (
        parsed &&
        typeof parsed.apiUrl === 'string' &&
        typeof parsed.token === 'string' &&
        typeof parsed.userId === 'string' &&
        typeof parsed.expiresAt === 'number' &&
        parsed.expiresAt > Date.now()
      ) {
        if (parsed.apiUrl === 'https://pwa-sync-worker.pwa-sync-worker.workers.dev') {
          parsed.apiUrl = DEFAULT_SYNC_API_URL;
          try {
            localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(parsed));
          } catch { }
        }
        return parsed as CloudSession;
      }
      localStorage.removeItem(SESSION_STORAGE_KEY);
    } catch { }
    return null;
  }

  private saveSession(sess: CloudSession): void {
    this.session.set(sess);
    try {
      localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(sess));
    } catch { }
  }

  private clearSession(): void {
    this.session.set(null);
    try {
      localStorage.removeItem(SESSION_STORAGE_KEY);
    } catch { }
  }

  private readLocalOwner(appId: string): string | null {
    try {
      return localStorage.getItem(`${LOCAL_OWNER_PREFIX}${appId}`);
    } catch {
      return null;
    }
  }

  private writeLocalOwner(appId: string, userId: string): void {
    try {
      localStorage.setItem(`${LOCAL_OWNER_PREFIX}${appId}`, userId.trim().toLowerCase());
    } catch { }
  }

  private clearLocalOwner(appId: string): void {
    try {
      localStorage.removeItem(`${LOCAL_OWNER_PREFIX}${appId}`);
    } catch { }
  }

  private readMeta(appId: string): AppSyncMeta {
    try {
      const raw = localStorage.getItem(`${META_KEY_PREFIX}${appId}`);
      if (!raw) return emptyMeta();
      const parsed = JSON.parse(raw) as Partial<AppSyncMeta>;
      return {
        cursor: typeof parsed.cursor === 'number' ? parsed.cursor : 0,
        lastSyncedAt: typeof parsed.lastSyncedAt === 'string' ? parsed.lastSyncedAt : null,
        dirtyChunks: Array.isArray(parsed.dirtyChunks) ? parsed.dirtyChunks : [],
        initialized: Boolean(parsed.initialized),
      };
    } catch {
      return emptyMeta();
    }
  }

  private writeMeta(appId: string, meta: AppSyncMeta): void {
    try {
      localStorage.setItem(`${META_KEY_PREFIX}${appId}`, JSON.stringify(meta));
    } catch { }
  }

  private clearMeta(appId: string): void {
    try {
      localStorage.removeItem(`${META_KEY_PREFIX}${appId}`);
    } catch { }
  }

  private readE2eeCheck(appId: string): string | null {
    try {
      return localStorage.getItem(`${E2EE_CHECK_PREFIX}${appId}`);
    } catch {
      return null;
    }
  }

  private writeE2eeCheck(appId: string, cipher: string): void {
    try {
      localStorage.setItem(`${E2EE_CHECK_PREFIX}${appId}`, cipher);
    } catch { }
  }

  private clearE2eeCheck(appId: string): void {
    try {
      localStorage.removeItem(`${E2EE_CHECK_PREFIX}${appId}`);
    } catch { }
  }
}
