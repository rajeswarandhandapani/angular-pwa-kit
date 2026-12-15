// Pure HTTP sync client, multi-user account API helpers, owner reconciliation, and record merge helpers.

import { deriveAuthProof } from './crypto';

export const DEFAULT_SYNC_API_URL = 'https://sync.rajeswarandhandapani.com';
const MAX_CHUNKS_PER_BATCH = 100;

export type CloudUserRole = 'admin' | 'user';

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
  displayName?: string;
  role?: CloudUserRole;
  expiresAt: number;
}

export interface CloudProfile {
  userId: string;
  displayName: string;
  role: CloudUserRole;
  expiresAt?: number;
}

export interface AdminUserRecord {
  userId: string;
  displayName: string;
  role: CloudUserRole;
  disabled: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface AdminInviteRecord {
  codeHash: string;
  purpose: 'register' | 'reset';
  suggestedUserId: string | null;
  displayName: string | null;
  role: CloudUserRole;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
}

export interface CreatedInviteResponse extends AdminInviteRecord {
  code: string;
}

export interface AdminDirectoryResponse {
  users: AdminUserRecord[];
  invites: AdminInviteRecord[];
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
  allowAnonymousMerge?: boolean;
  exportChunks: (chunkIds?: string[]) => Promise<ExportedChunk[]>;
  mergeChunks: (chunks: PulledChunk[]) => Promise<string[]>;
  clearLocalData?: () => Promise<void>;
  onSyncSettled?: (result: { ok: boolean; pulledCount: number }) => Promise<void> | void;
}

export interface LocalOwnerDecision {
  clearLocal: boolean;
  nextOwner: string | null;
  forceFullPull: boolean;
}

/**
 * Pure state-machine deciding whether local app storage must be wiped before hydrating/syncing.
 * Prevents cross-user data leakage across same-origin PWAs and after 401 session expiry.
 */
export function reconcileLocalOwnerAction(input: {
  sessionUserId: string | null;
  localOwner: string | null;
  metaInitialized: boolean;
  allowAnonymousMerge?: boolean;
}): LocalOwnerDecision {
  const sessionUser = input.sessionUserId?.trim().toLowerCase() || null;
  const owner = input.localOwner?.trim().toLowerCase() || null;

  if (sessionUser) {
    if (owner && owner !== sessionUser) {
      return { clearLocal: true, nextOwner: sessionUser, forceFullPull: true };
    }
    if (owner === sessionUser) {
      return { clearLocal: false, nextOwner: sessionUser, forceFullPull: false };
    }
    return { clearLocal: false, nextOwner: sessionUser, forceFullPull: !input.metaInitialized };
  }

  if (owner) {
    return { clearLocal: true, nextOwner: null, forceFullPull: false };
  }

  return { clearLocal: false, nextOwner: null, forceFullPull: false };
}

export function formatGreeting(nameOrUserId: string | null, date: Date = new Date()): string {
  const clean = (nameOrUserId ?? '').trim();
  if (!clean) return '';
  const name = clean === clean.toLowerCase() ? clean[0].toUpperCase() + clean.slice(1) : clean;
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

interface AuthSessionPayload {
  token: string;
  userId: string;
  displayName?: string;
  role?: CloudUserRole;
  expiresAt: number;
}

function toCloudSession(base: string, data: AuthSessionPayload): CloudSession {
  return {
    apiUrl: base,
    token: data.token,
    userId: data.userId,
    ...(data.displayName ? { displayName: data.displayName } : {}),
    ...(data.role === 'admin' || data.role === 'user' ? { role: data.role } : {}),
    expiresAt: data.expiresAt,
  };
}

export async function loginToCloud(
  apiUrl: string,
  userId: string,
  password: string,
  fetchFn: typeof fetch = fetch,
): Promise<CloudSession> {
  const base = normalizeApiUrl(apiUrl);
  const authProof = await deriveAuthProof(userId, password);
  const data = await requestJson<AuthSessionPayload>(
    `${base}/auth/login`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: userId.trim().toLowerCase(), authProof }),
    },
    fetchFn,
  );
  return toCloudSession(base, data);
}

export async function registerWithInvite(
  apiUrl: string,
  params: { inviteCode: string; userId: string; displayName?: string; password: string },
  fetchFn: typeof fetch = fetch,
): Promise<CloudSession> {
  const base = normalizeApiUrl(apiUrl);
  const normalizedUser = params.userId.trim().toLowerCase();
  const authProof = await deriveAuthProof(normalizedUser, params.password);
  const data = await requestJson<AuthSessionPayload>(
    `${base}/auth/register`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inviteCode: params.inviteCode.trim(),
        userId: normalizedUser,
        displayName: params.displayName?.trim() || undefined,
        authProof,
      }),
    },
    fetchFn,
  );
  return toCloudSession(base, data);
}

export async function resetPasswordWithCode(
  apiUrl: string,
  params: { code: string; userId: string; newPassword: string },
  fetchFn: typeof fetch = fetch,
): Promise<CloudSession> {
  const base = normalizeApiUrl(apiUrl);
  const normalizedUser = params.userId.trim().toLowerCase();
  const newAuthProof = await deriveAuthProof(normalizedUser, params.newPassword);
  const data = await requestJson<AuthSessionPayload>(
    `${base}/auth/reset-password`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: params.code.trim(),
        userId: normalizedUser,
        newAuthProof,
      }),
    },
    fetchFn,
  );
  return toCloudSession(base, data);
}

export async function fetchCloudMe(
  session: CloudSession,
  fetchFn: typeof fetch = fetch,
): Promise<CloudProfile> {
  const base = normalizeApiUrl(session.apiUrl);
  return requestJson<CloudProfile>(
    `${base}/auth/me`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${session.token}` },
    },
    fetchFn,
  );
}

export async function refreshCloudSession(
  session: CloudSession,
  fetchFn: typeof fetch = fetch,
): Promise<CloudSession> {
  const base = normalizeApiUrl(session.apiUrl);
  const data = await requestJson<AuthSessionPayload>(
    `${base}/auth/refresh`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.token}` },
    },
    fetchFn,
  );
  return toCloudSession(base, data);
}

export async function updateCloudProfile(
  session: CloudSession,
  patch: { displayName: string },
  fetchFn: typeof fetch = fetch,
): Promise<CloudProfile> {
  const base = normalizeApiUrl(session.apiUrl);
  return requestJson<CloudProfile>(
    `${base}/auth/profile`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({ displayName: patch.displayName.trim() }),
    },
    fetchFn,
  );
}

export async function changeCloudPassword(
  session: CloudSession,
  currentPassword: string,
  newPassword: string,
  fetchFn: typeof fetch = fetch,
): Promise<CloudSession> {
  const base = normalizeApiUrl(session.apiUrl);
  const [currentAuthProof, newAuthProof] = await Promise.all([
    deriveAuthProof(session.userId, currentPassword),
    deriveAuthProof(session.userId, newPassword),
  ]);
  const data = await requestJson<AuthSessionPayload>(
    `${base}/auth/change-password`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify({ currentAuthProof, newAuthProof }),
    },
    fetchFn,
  );
  return toCloudSession(base, data);
}

export async function logoutAllCloudSessions(
  session: CloudSession,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const base = normalizeApiUrl(session.apiUrl);
  await requestJson<{ ok: boolean }>(
    `${base}/auth/logout-all`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${session.token}` },
    },
    fetchFn,
  );
}

export async function listAdminUsers(
  session: CloudSession,
  fetchFn: typeof fetch = fetch,
): Promise<AdminDirectoryResponse> {
  const base = normalizeApiUrl(session.apiUrl);
  return requestJson<AdminDirectoryResponse>(
    `${base}/admin/users`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${session.token}` },
    },
    fetchFn,
  );
}

export async function createAdminInvite(
  session: CloudSession,
  payload: {
    purpose?: 'register' | 'reset';
    suggestedUserId?: string;
    displayName?: string;
    role?: CloudUserRole;
    expiresInHours?: number;
  },
  fetchFn: typeof fetch = fetch,
): Promise<CreatedInviteResponse> {
  const base = normalizeApiUrl(session.apiUrl);
  return requestJson<CreatedInviteResponse>(
    `${base}/admin/invites`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify(payload),
    },
    fetchFn,
  );
}

export async function revokeAdminInvite(
  session: CloudSession,
  codeHash: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  const base = normalizeApiUrl(session.apiUrl);
  await requestJson<{ codeHash: string; revoked: boolean }>(
    `${base}/admin/invites/${encodeURIComponent(codeHash)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${session.token}` },
    },
    fetchFn,
  );
}

export async function updateAdminUser(
  session: CloudSession,
  targetUserId: string,
  patch: {
    disabled?: boolean;
    role?: CloudUserRole;
    displayName?: string;
    revokeSessions?: boolean;
  },
  fetchFn: typeof fetch = fetch,
): Promise<AdminUserRecord> {
  const base = normalizeApiUrl(session.apiUrl);
  return requestJson<AdminUserRecord>(
    `${base}/admin/users/${encodeURIComponent(targetUserId)}`,
    {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.token}`,
      },
      body: JSON.stringify(patch),
    },
    fetchFn,
  );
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

/**
 * Computes the next pull cursor without advancing past unpulled remote writes.
 * Never uses push/pull serverTime, which could skip concurrent chunks from other devices.
 */
export function computeNextSyncCursor(input: {
  previousCursor: number;
  pulledCursor: number;
  fullPull: boolean;
}): number {
  const pulled = Math.max(0, Math.floor(input.pulledCursor || 0));
  if (input.fullPull) return pulled;
  const prev = Math.max(0, Math.floor(input.previousCursor || 0));
  return Math.max(prev, pulled);
}

/**
 * Avoids re-uploading unchanged chunks that were just pulled from the server on a full pull.
 * Local-only chunks (missing remotely) and chunks with local edits/wins are still pushed.
 */
export function filterChunksToPush(input: {
  exported: ExportedChunk[];
  fullPull: boolean;
  pulledChunkIds: ReadonlySet<string>;
  mustPushChunkIds: ReadonlySet<string>;
}): ExportedChunk[] {
  if (!input.fullPull) return input.exported;
  return input.exported.filter(
    chunk => !input.pulledChunkIds.has(chunk.chunkId) || input.mustPushChunkIds.has(chunk.chunkId),
  );
}

/**
 * Retains dirty chunks that were modified again after exportChunks() started or were not part
 * of this push attempt, preventing edits made while a sync is in flight from being silently dropped.
 */
export function computeRemainingDirtyChunks(input: {
  latestDirtyChunks: readonly string[];
  attemptedChunkIds: ReadonlySet<string>;
  pushedChunkIds: ReadonlySet<string>;
  dirtySeqByChunk: ReadonlyMap<string, number>;
  exportStartSeq: number;
}): string[] {
  const remaining: string[] = [];
  for (const id of input.latestDirtyChunks) {
    const seq = input.dirtySeqByChunk.get(id) ?? 0;
    const dirtiedAfterExport = seq > input.exportStartSeq;
    const handled = input.pushedChunkIds.has(id) || input.attemptedChunkIds.has(id);
    if (dirtiedAfterExport || !handled) {
      remaining.push(id);
    }
  }
  return remaining;
}
