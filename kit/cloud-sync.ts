// Pure HTTP sync client and record merge helpers for the Cloudflare Worker sync API.

import { deriveAuthProof } from './crypto';

export const DEFAULT_SYNC_API_URL = 'https://sync.rajeswarandhandapani.com';
const MAX_CHUNKS_PER_BATCH = 100;

export class CloudSyncError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'CloudSyncError';
    this.status = status;
  }
}

export interface CloudSession {
  apiUrl: string;
  token: string;
  userId: string;
  expiresAt: number;
}

export interface RemoteSyncChunk {
  chunkId: string;
  payload: string;
  encrypted: boolean;
  updatedAt: number;
  deleted: boolean;
}

export interface OutgoingSyncChunk {
  chunkId: string;
  payload: string;
  encrypted?: boolean;
  deleted?: boolean;
}

export interface PullResponse {
  appId: string;
  serverTime: number;
  cursor: number;
  chunks: RemoteSyncChunk[];
}

export interface PushResponse {
  appId: string;
  serverTime: number;
  saved: number;
}

export interface ExportedChunk {
  chunkId: string;
  data: unknown;
  deleted?: boolean;
}

export interface PulledChunk {
  chunkId: string;
  data: unknown;
  updatedAt: number;
  deleted: boolean;
}

export interface CloudSyncAdapter {
  appId: string;
  requireEncryption?: boolean;
  exportChunks: (chunkIds?: string[]) => Promise<ExportedChunk[]>;
  mergeChunks: (chunks: PulledChunk[]) => Promise<string[]>;
  clearLocalData?: () => Promise<void>;
}

export function formatGreeting(userId: string | null, date: Date = new Date()): string {
  const clean = (userId ?? '').trim();
  if (!clean) return '';
  const name = clean[0].toUpperCase() + clean.slice(1);
  const hour = date.getHours();
  if (hour < 12) return `Good morning, ${name}`;
  if (hour < 17) return `Good afternoon, ${name}`;
  return `Good evening, ${name}`;
}

export interface TimestampedRecord {
  _updatedAt?: number;
  _deleted?: boolean;
}

export function normalizeApiUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

async function readErrorMessage(res: Response): Promise<string> {
  try {
    const data = (await res.json()) as { error?: unknown };
    if (typeof data?.error === 'string' && data.error) return data.error;
  } catch { }
  return `Sync request failed (${res.status}).`;
}

async function requestJson<T>(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch,
): Promise<T> {
  const res = await fetchFn(url, init);
  if (!res.ok) {
    throw new CloudSyncError(await readErrorMessage(res), res.status);
  }
  return (await res.json()) as T;
}

export async function loginToCloud(
  apiUrl: string,
  userId: string,
  password: string,
  fetchFn: typeof fetch = fetch,
): Promise<CloudSession> {
  const base = normalizeApiUrl(apiUrl);
  const authProof = await deriveAuthProof(userId, password);
  const data = await requestJson<{ token: string; userId: string; expiresAt: number }>(
    `${base}/auth/login`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: userId.trim().toLowerCase(), authProof }),
    },
    fetchFn,
  );
  return {
    apiUrl: base,
    token: data.token,
    userId: data.userId,
    expiresAt: data.expiresAt,
  };
}

export async function refreshCloudSession(
  session: CloudSession,
  fetchFn: typeof fetch = fetch,
): Promise<CloudSession> {
  const base = normalizeApiUrl(session.apiUrl);
  const data = await requestJson<{ token: string; userId: string; expiresAt: number }>(
    `${base}/auth/refresh`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.token}` },
    },
    fetchFn,
  );
  return {
    apiUrl: base,
    token: data.token,
    userId: data.userId,
    expiresAt: data.expiresAt,
  };
}

export async function pullCloudChunks(
  session: CloudSession,
  appId: string,
  since: number,
  fetchFn: typeof fetch = fetch,
): Promise<PullResponse> {
  const base = normalizeApiUrl(session.apiUrl);
  const safeSince = Math.max(0, Math.floor(since));
  return requestJson<PullResponse>(
    `${base}/sync/${encodeURIComponent(appId)}/chunks?since=${safeSince}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${session.token}` },
    },
    fetchFn,
  );
}

export async function pushCloudChunks(
  session: CloudSession,
  appId: string,
  chunks: OutgoingSyncChunk[],
  fetchFn: typeof fetch = fetch,
  opts?: { keepalive?: boolean },
): Promise<PushResponse> {
  const base = normalizeApiUrl(session.apiUrl);
  if (chunks.length === 0) {
    return { appId, serverTime: Date.now(), saved: 0 };
  }

  let serverTime = Date.now();
  let saved = 0;

  for (let i = 0; i < chunks.length; i += MAX_CHUNKS_PER_BATCH) {
    const slice = chunks.slice(i, i + MAX_CHUNKS_PER_BATCH);
    const body = JSON.stringify({ chunks: slice });
    const useKeepalive = Boolean(opts?.keepalive && body.length <= 60_000);
    const init: RequestInit = {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body,
      ...(useKeepalive ? { keepalive: true } : {}),
    };
    const res = await fetchFn(
      `${base}/sync/${encodeURIComponent(appId)}/chunks`,
      init,
    );
    if (!res.ok) {
      throw new CloudSyncError(await readErrorMessage(res), res.status);
    }
    const parsed = (await res.json()) as PushResponse;
    serverTime = parsed.serverTime;
    saved += parsed.saved;
  }

  return { appId, serverTime, saved };
}

export async function deleteCloudAppBackup(
  session: CloudSession,
  appId: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const base = normalizeApiUrl(session.apiUrl);
  await requestJson<{ appId: string; deleted: boolean }>(
    `${base}/sync/${encodeURIComponent(appId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${session.token}` },
    },
    fetchFn,
  );
}

export function mergeRecordMap<T extends TimestampedRecord>(
  localMap: Record<string, T>,
  remoteMap: Record<string, T>,
): { merged: Record<string, T>; localWins: string[]; changed: boolean } {
  const merged: Record<string, T> = {};
  const localWins: string[] = [];
  let changed = false;

  const keys = new Set([...Object.keys(localMap), ...Object.keys(remoteMap)]);
  for (const key of keys) {
    const hasLocal = Object.prototype.hasOwnProperty.call(localMap, key);
    const hasRemote = Object.prototype.hasOwnProperty.call(remoteMap, key);

    if (hasLocal && !hasRemote) {
      merged[key] = localMap[key];
      localWins.push(key);
    } else if (!hasLocal && hasRemote) {
      merged[key] = remoteMap[key];
      changed = true;
    } else {
      const localItem = localMap[key];
      const remoteItem = remoteMap[key];
      const localTs = localItem._updatedAt ?? 0;
      const remoteTs = remoteItem._updatedAt ?? 0;

      if (remoteTs > localTs) {
        merged[key] = remoteItem;
        changed = true;
      } else if (localTs > remoteTs) {
        merged[key] = localItem;
        localWins.push(key);
      } else {
        merged[key] = localItem;
      }
    }
  }

  return { merged, localWins, changed };
}
