import {
  signJwt,
  verifyAuthProof,
  verifyJwt,
  type JwtPayload,
  type UserHashRecord,
} from './crypto.ts';

export interface Env {
  DB: D1Database;
  AUTH_USERS_JSON: string;
  JWT_SECRET: string;
  ALLOWED_ORIGINS?: string;
  ALLOW_LOCALHOST?: string;
}

export const ALLOWED_APPS = new Set([
  'daily-planner',
  'english-fluency',
  'kid-learning-games',
  'money-manager',
  'workout-tracker',
]);

const MAX_CHUNKS_PER_BATCH = 100;
const MAX_CHUNK_BYTES = 524_288; // 512 KiB per chunk
const CHUNK_ID_RE = /^[a-zA-Z0-9._-]{1,120}$/;
const LOCALHOST_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const RATE_LIMIT_MAX_FAILS = 10;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

interface SyncChunkRow {
  chunk_id: string;
  payload: string;
  encrypted: number;
  updated_at: number;
  deleted: number;
}

interface LoginAttemptRow {
  fail_count: number;
  window_start: number;
}

interface IncomingChunk {
  chunkId: string;
  payload: string;
  encrypted?: boolean;
  deleted?: boolean;
}

export function buildCorsHeaders(origin: string | null, env: Env): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };

  if (!origin) return headers;

  const allowedList = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  const allowLocalhost = env.ALLOW_LOCALHOST === 'true' && LOCALHOST_ORIGIN_RE.test(origin);

  if (allowedList.includes(origin) || allowLocalhost) {
    headers['Access-Control-Allow-Origin'] = origin;
  }

  return headers;
}

function jsonResponse(
  body: unknown,
  status: number,
  corsHeaders: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders,
      ...extraHeaders,
    },
  });
}

function errorResponse(
  status: number,
  error: string,
  corsHeaders: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Response {
  return jsonResponse({ error }, status, corsHeaders, extraHeaders);
}

async function parseJsonBody<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

function parseUsers(raw: string | undefined): Record<string, UserHashRecord> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, UserHashRecord>;
    const normalized: Record<string, UserHashRecord> = {};
    for (const [k, v] of Object.entries(parsed)) {
      normalized[k.trim().toLowerCase()] = v;
    }
    return normalized;
  } catch {
    return {};
  }
}

function clientIp(request: Request): string {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get('X-Forwarded-For');
  if (xff) return xff.split(',')[0].trim();
  return 'unknown';
}

async function requireAuth(request: Request, env: Env): Promise<JwtPayload | null> {
  const auth = request.headers.get('Authorization');
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice('Bearer '.length).trim();
  if (!token || !env.JWT_SECRET) return null;
  return verifyJwt(token, env.JWT_SECRET);
}

async function checkRateLimit(
  db: D1Database,
  attemptKey: string,
  now: number,
): Promise<{ blocked: boolean; retryAfterSec: number; existing: LoginAttemptRow | null }> {
  const row = await db
    .prepare('SELECT fail_count, window_start FROM login_attempts WHERE attempt_key = ?')
    .bind(attemptKey)
    .first<LoginAttemptRow>();

  if (!row) return { blocked: false, retryAfterSec: 0, existing: null };

  const elapsed = now - row.window_start;
  if (elapsed >= RATE_LIMIT_WINDOW_MS) {
    return { blocked: false, retryAfterSec: 0, existing: null };
  }

  if (row.fail_count >= RATE_LIMIT_MAX_FAILS) {
    const retryAfterSec = Math.max(1, Math.ceil((RATE_LIMIT_WINDOW_MS - elapsed) / 1000));
    return { blocked: true, retryAfterSec, existing: row };
  }

  return { blocked: false, retryAfterSec: 0, existing: row };
}

async function recordFailedAttempt(
  db: D1Database,
  attemptKey: string,
  existing: LoginAttemptRow | null,
  now: number,
): Promise<void> {
  if (!existing) {
    await db
      .prepare(
        `INSERT INTO login_attempts (attempt_key, fail_count, window_start)
         VALUES (?, 1, ?)
         ON CONFLICT(attempt_key) DO UPDATE SET fail_count = 1, window_start = excluded.window_start`,
      )
      .bind(attemptKey, now)
      .run();
    return;
  }

  await db
    .prepare('UPDATE login_attempts SET fail_count = ? WHERE attempt_key = ?')
    .bind(existing.fail_count + 1, attemptKey)
    .run();
}

async function clearAttempts(db: D1Database, attemptKey: string): Promise<void> {
  await db.prepare('DELETE FROM login_attempts WHERE attempt_key = ?').bind(attemptKey).run();
}

async function handleLogin(
  request: Request,
  env: Env,
  cors: Record<string, string>,
): Promise<Response> {
  if (!env.JWT_SECRET || !env.AUTH_USERS_JSON) {
    return errorResponse(500, 'Server auth secrets are not configured.', cors);
  }

  const body = await parseJsonBody<{ userId?: unknown; authProof?: unknown }>(request);
  if (!body || typeof body.userId !== 'string' || typeof body.authProof !== 'string') {
    return errorResponse(400, 'userId and authProof are required.', cors);
  }

  const userId = body.userId.trim().toLowerCase();
  if (!userId || !body.authProof) {
    return errorResponse(400, 'userId and authProof must be non-empty.', cors);
  }

  const now = Date.now();
  const attemptKey = `${clientIp(request)}:${userId}`;
  const limit = await checkRateLimit(env.DB, attemptKey, now);
  if (limit.blocked) {
    return errorResponse(
      429,
      'Too many failed login attempts. Try again later.',
      cors,
      { 'Retry-After': String(limit.retryAfterSec) },
    );
  }

  const users = parseUsers(env.AUTH_USERS_JSON);
  const valid = await verifyAuthProof(body.authProof, users[userId]);
  if (!valid) {
    await recordFailedAttempt(env.DB, attemptKey, limit.existing, now);
    return errorResponse(401, 'Invalid userId or password.', cors);
  }

  await clearAttempts(env.DB, attemptKey);
  const { token, expiresAt } = await signJwt(userId, env.JWT_SECRET);
  return jsonResponse({ token, userId, expiresAt }, 200, cors);
}

async function handlePullChunks(
  request: Request,
  env: Env,
  userId: string,
  appId: string,
  url: URL,
  cors: Record<string, string>,
): Promise<Response> {
  const sinceParam = url.searchParams.get('since');
  let since = 0;
  if (sinceParam !== null && sinceParam !== '') {
    const parsed = Number(sinceParam);
    if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
      return errorResponse(400, 'since must be a non-negative integer timestamp.', cors);
    }
    since = parsed;
  }

  const { results } = await env.DB.prepare(
    `SELECT chunk_id, payload, encrypted, updated_at, deleted
     FROM sync_chunks
     WHERE user_id = ? AND app_id = ? AND updated_at > ?
     ORDER BY updated_at ASC`,
  )
    .bind(userId, appId, since)
    .all<SyncChunkRow>();

  const rows = results ?? [];
  const cursor = rows.length ? rows[rows.length - 1].updated_at : since;

  return jsonResponse(
    {
      appId,
      serverTime: Date.now(),
      cursor,
      chunks: rows.map(r => ({
        chunkId: r.chunk_id,
        payload: r.payload,
        encrypted: r.encrypted === 1,
        updatedAt: r.updated_at,
        deleted: r.deleted === 1,
      })),
    },
    200,
    cors,
  );
}

async function handlePushChunks(
  request: Request,
  env: Env,
  userId: string,
  appId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const body = await parseJsonBody<{ chunks?: unknown }>(request);
  if (!body || !Array.isArray(body.chunks)) {
    return errorResponse(400, 'Body must include a chunks array.', cors);
  }

  if (body.chunks.length > MAX_CHUNKS_PER_BATCH) {
    return errorResponse(
      413,
      `At most ${MAX_CHUNKS_PER_BATCH} chunks may be pushed in one batch.`,
      cors,
    );
  }

  const incoming: IncomingChunk[] = [];
  for (const item of body.chunks) {
    if (!item || typeof item !== 'object') {
      return errorResponse(400, 'Each chunk must be an object.', cors);
    }
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.chunkId !== 'string' || !CHUNK_ID_RE.test(candidate.chunkId)) {
      return errorResponse(400, 'Invalid chunkId.', cors);
    }
    if (typeof candidate.payload !== 'string') {
      return errorResponse(400, 'Chunk payload must be a string.', cors);
    }
    if (candidate.payload.length > MAX_CHUNK_BYTES) {
      return errorResponse(413, `Chunk ${candidate.chunkId} exceeds 512 KiB limit.`, cors);
    }
    incoming.push({
      chunkId: candidate.chunkId,
      payload: candidate.payload,
      encrypted: Boolean(candidate.encrypted),
      deleted: Boolean(candidate.deleted),
    });
  }

  const serverTime = Date.now();
  if (incoming.length > 0) {
    const stmt = env.DB.prepare(
      `INSERT INTO sync_chunks (user_id, app_id, chunk_id, payload, encrypted, updated_at, deleted)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, app_id, chunk_id) DO UPDATE SET
         payload = excluded.payload,
         encrypted = excluded.encrypted,
         updated_at = excluded.updated_at,
         deleted = excluded.deleted`,
    );
    await env.DB.batch(
      incoming.map(c =>
        stmt.bind(
          userId,
          appId,
          c.chunkId,
          c.payload,
          c.encrypted ? 1 : 0,
          serverTime,
          c.deleted ? 1 : 0,
        ),
      ),
    );
  }

  return jsonResponse({ appId, serverTime, saved: incoming.length }, 200, cors);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const cors = buildCorsHeaders(request.headers.get('Origin'), env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (request.method === 'GET' && path === '/health') {
        return jsonResponse(
          {
            ok: true,
            service: 'pwa-sync-worker',
            apps: Array.from(ALLOWED_APPS),
          },
          200,
          cors,
        );
      }

      if (request.method === 'POST' && path === '/auth/login') {
        return await handleLogin(request, env, cors);
      }

      if (request.method === 'GET' && path === '/auth/me') {
        const claims = await requireAuth(request, env);
        if (!claims) return errorResponse(401, 'Unauthorized.', cors);
        return jsonResponse({ userId: claims.sub, expiresAt: claims.exp * 1000 }, 200, cors);
      }

      if (request.method === 'POST' && path === '/auth/refresh') {
        const claims = await requireAuth(request, env);
        if (!claims) return errorResponse(401, 'Unauthorized.', cors);
        const { token, expiresAt } = await signJwt(claims.sub, env.JWT_SECRET);
        return jsonResponse({ token, userId: claims.sub, expiresAt }, 200, cors);
      }

      const chunksMatch = path.match(/^\/sync\/([a-z0-9-]+)\/chunks$/);
      if (chunksMatch) {
        const claims = await requireAuth(request, env);
        if (!claims) return errorResponse(401, 'Unauthorized.', cors);

        const appId = chunksMatch[1];
        if (!ALLOWED_APPS.has(appId)) {
          return errorResponse(400, `Unsupported appId: ${appId}`, cors);
        }

        if (request.method === 'GET') {
          return await handlePullChunks(request, env, claims.sub, appId, url, cors);
        }
        if (request.method === 'PUT') {
          return await handlePushChunks(request, env, claims.sub, appId, cors);
        }
      }

      const appDeleteMatch = path.match(/^\/sync\/([a-z0-9-]+)$/);
      if (appDeleteMatch && request.method === 'DELETE') {
        const claims = await requireAuth(request, env);
        if (!claims) return errorResponse(401, 'Unauthorized.', cors);

        const appId = appDeleteMatch[1];
        if (!ALLOWED_APPS.has(appId)) {
          return errorResponse(400, `Unsupported appId: ${appId}`, cors);
        }

        await env.DB.prepare('DELETE FROM sync_chunks WHERE user_id = ? AND app_id = ?')
          .bind(claims.sub, appId)
          .run();
        return jsonResponse({ appId, deleted: true }, 200, cors);
      }

      return errorResponse(404, 'Not found.', cors);
    } catch (err) {
      console.error('Unhandled worker error:', err);
      return errorResponse(500, 'Internal server error.', cors);
    }
  },
};
