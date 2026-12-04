// Shared Angular Signal service coordinating cloud auth, debounced sync, and E2EE unlock state.

import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import {
  CloudSyncError,
  DEFAULT_SYNC_API_URL,
  deleteCloudAppBackup,
  formatGreeting,
  loginToCloud,
  normalizeApiUrl,
  pullCloudChunks,
  pushCloudChunks,
  refreshCloudSession,
  type CloudSession,
  type CloudSyncAdapter,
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
  private syncQueued = false;
  private listenersAttached = false;

  private readonly nowHour = signal(new Date().getHours());

  readonly configured = signal(false);
  readonly session = signal<CloudSession | null>(this.readSession());
  readonly signedIn = computed(() => this.session() !== null);
  readonly userId = computed(() => this.session()?.userId ?? null);
  readonly greeting = computed(() =>
    formatGreeting(this.userId(), new Date(2000, 0, 1, this.nowHour())),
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

  constructor() {
    this.destroyRef.onDestroy(() => {
      if (this.debounceTimer) clearTimeout(this.debounceTimer);
      if (this.pollTimer) clearInterval(this.pollTimer);
      if (this.listenersAttached && typeof window !== 'undefined' && typeof document !== 'undefined') {
        window.removeEventListener('online', this.onOnline);
        window.removeEventListener('pagehide', this.onPageHide);
        document.removeEventListener('visibilitychange', this.onVisibility);
      }
    });
  }

  configure(adapter: CloudSyncAdapter, opts?: { apiUrl?: string }): void {
    this.adapter = adapter;
    this.configured.set(true);
    this.nowHour.set(new Date().getHours());
    this.requireEncryption.set(Boolean(adapter.requireEncryption));

    if (opts?.apiUrl) {
      this.apiUrl.set(normalizeApiUrl(opts.apiUrl));
    } else if (this.session()?.apiUrl) {
      this.apiUrl.set(this.session()!.apiUrl);
    }

    const meta = this.readMeta(adapter.appId);
    this.lastSyncedAt.set(meta.lastSyncedAt);
    this.hasPending.set(meta.dirtyChunks.length > 0);
    this.lastError.set(null);
    this.attachListeners();

    const sess = this.session();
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

    void this.syncNow();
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
      this.nowHour.set(new Date().getHours());
      this.saveSession(nextSession);
      this.apiUrl.set(nextSession.apiUrl);

      if (opts?.encryptionPassphrase) {
        this.encryptionPassphrase = opts.encryptionPassphrase;
        this.encryptionUnlocked.set(true);
      } else {
        this.encryptionPassphrase = null;
        this.encryptionUnlocked.set(false);
      }

      if (this.adapter) {
        const meta = this.readMeta(this.adapter.appId);
        meta.initialized = false;
        this.writeMeta(this.adapter.appId, meta);
        return await this.syncNow({ full: true });
      }

      this.status.set('synced');
      return true;
    } catch (err) {
      this.lastError.set(err instanceof Error ? err.message : 'Sign-in failed.');
      this.status.set('error');
      return false;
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

  async signOut(opts: { eraseLocal?: boolean } = {}): Promise<void> {
    const eraseLocal = opts.eraseLocal ?? true;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.syncQueued = false;

    const online = typeof navigator === 'undefined' || navigator.onLine;
    const unlocked = !this.requireEncryption() || Boolean(this.encryptionPassphrase);
    if (eraseLocal && this.signedIn() && online && unlocked && this.hasUnsyncedChanges()) {
      await this.syncNow().catch(() => false);
    }

    this.clearSession();
    this.encryptionPassphrase = null;
    this.encryptionUnlocked.set(false);
    if (this.adapter) {
      this.clearMeta(this.adapter.appId);
      this.clearE2eeCheck(this.adapter.appId);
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
      return true;
    }

    this.syncingInFlight = true;
    if (!opts?.silent) {
      this.status.set('syncing');
    }
    this.lastError.set(null);

    try {
      let activeSession = sess;
      if (activeSession.expiresAt - Date.now() < REFRESH_WINDOW_MS) {
        try {
          activeSession = await refreshCloudSession(activeSession);
          this.saveSession(activeSession);
        } catch (err) {
          if (err instanceof CloudSyncError && err.status === 401) throw err;
        }
      }

      const appId = this.adapter.appId;
      const meta = this.readMeta(appId);
      const fullPull = Boolean(opts?.full) || !meta.initialized;
      const since = fullPull ? 0 : meta.cursor;

      const pulled = await pullCloudChunks(activeSession, appId, since);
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

      const localWins = await this.adapter.mergeChunks(decodedChunks);
      const toPushIds = fullPull
        ? undefined
        : Array.from(new Set([...meta.dirtyChunks, ...localWins]));

      let pushServerTime = pulled.serverTime;
      const exported =
        toPushIds === undefined || toPushIds.length > 0
          ? await this.adapter.exportChunks(toPushIds)
          : [];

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

        const pushRes = await pushCloudChunks(
          activeSession,
          appId,
          outgoing,
          fetch,
          { keepalive: opts?.keepalive },
        );
        pushServerTime = pushRes.serverTime;
      }

      const pushedSet = new Set(exported.map(c => c.chunkId));
      const latestMeta = this.readMeta(appId);
      const remainingDirty = fullPull
        ? []
        : latestMeta.dirtyChunks.filter(id => !pushedSet.has(id));
      const nextIso = new Date().toISOString();

      this.writeMeta(appId, {
        cursor: Math.max(pulled.cursor, pushServerTime, latestMeta.cursor),
        lastSyncedAt: nextIso,
        dirtyChunks: remainingDirty,
        initialized: true,
      });

      this.hasPending.set(remainingDirty.length > 0);
      this.lastSyncedAt.set(nextIso);
      this.status.set('synced');
      this.lastError.set(null);
      if (this.requireEncryption() && this.encryptionPassphrase && !this.readE2eeCheck(appId)) {
        try {
          this.writeE2eeCheck(appId, await encryptJson({ v: 1 }, this.encryptionPassphrase));
        } catch { }
      }
      return true;
    } catch (err) {
      if (err instanceof CloudSyncError && err.status === 401) {
        await this.signOut({ eraseLocal: false });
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
      if (this.syncQueued) {
        this.syncQueued = false;
        void this.syncNow({ silent: true });
      }
    }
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
        await this.signOut({ eraseLocal: false });
        this.lastError.set('Session expired. Please sign in again.');
      } else {
        this.lastError.set(err instanceof Error ? err.message : 'Could not delete cloud backup.');
      }
      this.status.set('error');
      return false;
    }
  }

  private attachListeners(): void {
    if (this.listenersAttached || typeof window === 'undefined' || typeof document === 'undefined') {
      return;
    }
    this.listenersAttached = true;
    window.addEventListener('online', this.onOnline);
    window.addEventListener('pagehide', this.onPageHide);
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
