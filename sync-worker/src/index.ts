import {
  createServerPasswordRecord,
  generateInviteCode,
  normalizeInviteCode,
  sha256Hex,
  signJwt,
  verifyAuthProof,
  verifyJwt,
  type UserHashRecord,
  type UserRole,
} from './crypto.ts';

export interface Env {
  DB: D1Database;
  AUTH_USERS_JSON?: string;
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
const USER_ID_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const CODE_HASH_RE = /^[a-f0-9]{64}$/;
const LOCALHOST_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const RATE_LIMIT_MAX_FAILS = 10;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_DISPLAY_NAME_LEN = 60;
const DEFAULT_REGISTER_INVITE_HOURS = 168; // 7 days
const DEFAULT_RESET_INVITE_HOURS = 24;
const MAX_INVITE_HOURS = 720; // 30 days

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

interface UserRow {
  user_id: string;
  display_name: string;
  role: UserRole;
  salt: string;
  password_hash: string;
  iterations: number;
  token_version: number;
  disabled: number;
  created_at: number;
  updated_at: number;
}

interface InviteRow {
  code_hash: string;
  purpose: 'register' | 'reset';
  suggested_user_id: string | null;
  display_name: string | null;
  role: UserRole;
  created_by: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  used_by: string | null;
}

interface AuthContext {
  userId: string;
  displayName: string;
  role: UserRole;
  tokenVersion: number;
  expiresAt: number;
}

interface IncomingChunk {
  chunkId: string;
  payload: string;
  encrypted?: boolean;
  deleted?: boolean;
}

export function buildCorsHeaders(origin: string | null, env: Env): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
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

function defaultDisplayName(userId: string): string {
  const clean = userId.trim();
  if (!clean) return 'User';
  return clean[0].toUpperCase() + clean.slice(1);
}

function cleanDisplayName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (trimmed.length < 1 || trimmed.length > MAX_DISPLAY_NAME_LEN) return null;
  return trimmed;
}

function clientIp(request: Request): string {
  const cfIp = request.headers.get('CF-Connecting-IP');
  if (cfIp) return cfIp.trim();
  const xff = request.headers.get('X-Forwarded-For');
  if (xff) return xff.split(',')[0].trim();
  return 'unknown';
}

async function getUserFromDb(db: D1Database, userId: string): Promise<UserRow | null> {
  const row = await db
    .prepare(
      `SELECT user_id, display_name, role, salt, password_hash, iterations,
              token_version, disabled, created_at, updated_at
       FROM users
       WHERE user_id = ?`,
    )
    .bind(userId)
    .first<UserRow>();
  return row ?? null;
}

async function countActiveAdmins(db: D1Database): Promise<number> {
  const row = await db
    .prepare(`SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND disabled = 0`)
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

/**
 * Looks up a user in D1, transparently migrating legacy AUTH_USERS_JSON records on first use.
 * If no active admin exists in D1 yet, the first migrated legacy user is promoted to 'admin'.
 */
async function resolveOrPromoteUser(env: Env, userId: string): Promise<UserRow | null> {
  const existing = await getUserFromDb(env.DB, userId);
  if (existing) return existing;

  const legacyUsers = parseUsers(env.AUTH_USERS_JSON);
  const legacy = legacyUsers[userId];
  if (!legacy) return null;

  const now = Date.now();
  const adminCount = await countActiveAdmins(env.DB);
  const role: UserRole = adminCount === 0 ? 'admin' : 'user';
  const displayName = defaultDisplayName(userId);

  await env.DB.prepare(
    `INSERT OR IGNORE INTO users
       (user_id, display_name, role, salt, password_hash, iterations, token_version, disabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
  )
    .bind(userId, displayName, role, legacy.salt, legacy.hash, legacy.iterations, now, now)
    .run();

  return (
    (await getUserFromDb(env.DB, userId)) ?? {
      user_id: userId,
      display_name: displayName,
      role,
      salt: legacy.salt,
      password_hash: legacy.hash,
      iterations: legacy.iterations,
      token_version: 1,
      disabled: 0,
      created_at: now,
      updated_at: now,
    }
  );
}

async function requireAuth(request: Request, env: Env): Promise<AuthContext | null> {
  const auth = request.headers.get('Authorization');
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice('Bearer '.length).trim();
  if (!token || !env.JWT_SECRET) return null;

  const claims = await verifyJwt(token, env.JWT_SECRET);
  if (!claims) return null;

  const user = await resolveOrPromoteUser(env, claims.sub.trim().toLowerCase());
  if (!user || user.disabled === 1) return null;
  if (user.token_version !== (claims.tv ?? 1)) return null;

  return {
    userId: user.user_id,
    displayName: user.display_name,
    role: user.role === 'admin' ? 'admin' : 'user',
    tokenVersion: user.token_version,
    expiresAt: claims.exp * 1000,
  };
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
  if (!env.JWT_SECRET) {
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

  const user = await resolveOrPromoteUser(env, userId);
  const hashRecord: UserHashRecord | undefined = user
    ? { salt: user.salt, hash: user.password_hash, iterations: user.iterations }
    : undefined;

  const valid = await verifyAuthProof(body.authProof, hashRecord);
  if (!valid || !user) {
    await recordFailedAttempt(env.DB, attemptKey, limit.existing, now);
    return errorResponse(401, 'Invalid userId or password.', cors);
  }

  if (user.disabled === 1) {
    return errorResponse(403, 'This account has been disabled.', cors);
  }

  await clearAttempts(env.DB, attemptKey);
  const role: UserRole = user.role === 'admin' ? 'admin' : 'user';
  const { token, expiresAt } = await signJwt(user.user_id, env.JWT_SECRET, undefined, {
    tokenVersion: user.token_version,
    role,
  });
  return jsonResponse(
    {
      token,
      userId: user.user_id,
      displayName: user.display_name,
      role,
      expiresAt,
    },
    200,
    cors,
  );
}

async function handleRegister(
  request: Request,
  env: Env,
  cors: Record<string, string>,
): Promise<Response> {
  if (!env.JWT_SECRET) {
    return errorResponse(500, 'Server auth secrets are not configured.', cors);
  }

  const body = await parseJsonBody<{
    inviteCode?: unknown;
    userId?: unknown;
    displayName?: unknown;
    authProof?: unknown;
  }>(request);
  if (
    !body ||
    typeof body.inviteCode !== 'string' ||
    typeof body.userId !== 'string' ||
    typeof body.authProof !== 'string'
  ) {
    return errorResponse(400, 'inviteCode, userId, and authProof are required.', cors);
  }

  const now = Date.now();
  const attemptKey = `register:${clientIp(request)}`;
  const limit = await checkRateLimit(env.DB, attemptKey, now);
  if (limit.blocked) {
    return errorResponse(
      429,
      'Too many registration attempts. Try again later.',
      cors,
      { 'Retry-After': String(limit.retryAfterSec) },
    );
  }

  const userId = body.userId.trim().toLowerCase();
  if (!USER_ID_RE.test(userId)) {
    return errorResponse(
      400,
      'User ID must be 2–32 characters using lowercase letters, numbers, ".", "_", or "-".',
      cors,
    );
  }

  if (!body.authProof) {
    return errorResponse(400, 'authProof must be non-empty.', cors);
  }

  const normalizedCode = normalizeInviteCode(body.inviteCode);
  if (normalizedCode.length < 8) {
    await recordFailedAttempt(env.DB, attemptKey, limit.existing, now);
    return errorResponse(400, 'Invalid or expired invite code.', cors);
  }

  const codeHash = await sha256Hex(normalizedCode);
  const invite = await env.DB.prepare(
    `SELECT code_hash, purpose, suggested_user_id, display_name, role,
            created_by, created_at, expires_at, used_at, used_by
     FROM invites
     WHERE code_hash = ?`,
  )
    .bind(codeHash)
    .first<InviteRow>();

  if (!invite || invite.purpose !== 'register' || invite.used_at !== null || invite.expires_at <= now) {
    await recordFailedAttempt(env.DB, attemptKey, limit.existing, now);
    return errorResponse(400, 'Invalid or expired invite code.', cors);
  }

  if (invite.suggested_user_id && invite.suggested_user_id !== userId) {
    return errorResponse(
      400,
      `This invite is reserved for user ID "${invite.suggested_user_id}".`,
      cors,
    );
  }

  const displayName =
    cleanDisplayName(body.displayName) ??
    cleanDisplayName(invite.display_name) ??
    defaultDisplayName(userId);

  const existingUser = await resolveOrPromoteUser(env, userId);
  if (existingUser) {
    return errorResponse(409, 'User ID is already taken.', cors);
  }

  const claimRes = await env.DB.prepare(
    `UPDATE invites SET used_at = ?, used_by = ? WHERE code_hash = ? AND used_at IS NULL`,
  )
    .bind(now, userId, codeHash)
    .run();
  if (claimRes.meta && typeof claimRes.meta.changes === 'number' && claimRes.meta.changes === 0) {
    return errorResponse(400, 'This invite code has already been used.', cors);
  }

  const pwRecord = await createServerPasswordRecord(body.authProof);
  const role: UserRole = invite.role === 'admin' ? 'admin' : 'user';
  await env.DB.prepare(
    `INSERT INTO users
       (user_id, display_name, role, salt, password_hash, iterations, token_version, disabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)`,
  )
    .bind(userId, displayName, role, pwRecord.salt, pwRecord.hash, pwRecord.iterations, now, now)
    .run();

  await clearAttempts(env.DB, attemptKey);
  const { token, expiresAt } = await signJwt(userId, env.JWT_SECRET, undefined, {
    tokenVersion: 1,
    role,
  });

  return jsonResponse({ token, userId, displayName, role, expiresAt }, 201, cors);
}

async function handleResetPassword(
  request: Request,
  env: Env,
  cors: Record<string, string>,
): Promise<Response> {
  if (!env.JWT_SECRET) {
    return errorResponse(500, 'Server auth secrets are not configured.', cors);
  }

  const body = await parseJsonBody<{
    code?: unknown;
    userId?: unknown;
    newAuthProof?: unknown;
  }>(request);
  if (
    !body ||
    typeof body.code !== 'string' ||
    typeof body.userId !== 'string' ||
    typeof body.newAuthProof !== 'string' ||
    !body.newAuthProof
  ) {
    return errorResponse(400, 'code, userId, and newAuthProof are required.', cors);
  }

  const userId = body.userId.trim().toLowerCase();
  const now = Date.now();
  const attemptKey = `reset:${clientIp(request)}:${userId}`;
  const limit = await checkRateLimit(env.DB, attemptKey, now);
  if (limit.blocked) {
    return errorResponse(
      429,
      'Too many password reset attempts. Try again later.',
      cors,
      { 'Retry-After': String(limit.retryAfterSec) },
    );
  }

  const normalizedCode = normalizeInviteCode(body.code);
  if (normalizedCode.length < 8) {
    await recordFailedAttempt(env.DB, attemptKey, limit.existing, now);
    return errorResponse(400, 'Invalid or expired reset code.', cors);
  }

  const codeHash = await sha256Hex(normalizedCode);
  const invite = await env.DB.prepare(
    `SELECT code_hash, purpose, suggested_user_id, display_name, role,
            created_by, created_at, expires_at, used_at, used_by
     FROM invites
     WHERE code_hash = ?`,
  )
    .bind(codeHash)
    .first<InviteRow>();

  if (
    !invite ||
    invite.purpose !== 'reset' ||
    invite.used_at !== null ||
    invite.expires_at <= now ||
    invite.suggested_user_id !== userId
  ) {
    await recordFailedAttempt(env.DB, attemptKey, limit.existing, now);
    return errorResponse(400, 'Invalid or expired reset code.', cors);
  }

  const user = await resolveOrPromoteUser(env, userId);
  if (!user || user.disabled === 1) {
    return errorResponse(403, 'Account is not active.', cors);
  }

  const claimRes = await env.DB.prepare(
    `UPDATE invites SET used_at = ?, used_by = ? WHERE code_hash = ? AND used_at IS NULL`,
  )
    .bind(now, userId, codeHash)
    .run();
  if (claimRes.meta && typeof claimRes.meta.changes === 'number' && claimRes.meta.changes === 0) {
    return errorResponse(400, 'This reset code has already been used.', cors);
  }

  const pwRecord = await createServerPasswordRecord(body.newAuthProof);
  const nextVersion = user.token_version + 1;
  await env.DB.prepare(
    `UPDATE users
     SET salt = ?, password_hash = ?, iterations = ?, token_version = ?, updated_at = ?
     WHERE user_id = ?`,
  )
    .bind(pwRecord.salt, pwRecord.hash, pwRecord.iterations, nextVersion, now, userId)
    .run();

  await clearAttempts(env.DB, attemptKey);
  const role: UserRole = user.role === 'admin' ? 'admin' : 'user';
  const { token, expiresAt } = await signJwt(userId, env.JWT_SECRET, undefined, {
    tokenVersion: nextVersion,
    role,
  });

  return jsonResponse(
    {
      token,
      userId: user.user_id,
      displayName: user.display_name,
      role,
      expiresAt,
    },
    200,
    cors,
  );
}

async function handleUpdateProfile(
  request: Request,
  env: Env,
  auth: AuthContext,
  cors: Record<string, string>,
): Promise<Response> {
  const body = await parseJsonBody<{ displayName?: unknown }>(request);
  const displayName = cleanDisplayName(body?.displayName);
  if (!displayName) {
    return errorResponse(
      400,
      `displayName must be between 1 and ${MAX_DISPLAY_NAME_LEN} characters.`,
      cors,
    );
  }

  const now = Date.now();
  await env.DB.prepare('UPDATE users SET display_name = ?, updated_at = ? WHERE user_id = ?')
    .bind(displayName, now, auth.userId)
    .run();

  return jsonResponse({ userId: auth.userId, displayName, role: auth.role }, 200, cors);
}

async function handleChangePassword(
  request: Request,
  env: Env,
  auth: AuthContext,
  cors: Record<string, string>,
): Promise<Response> {
  const body = await parseJsonBody<{ currentAuthProof?: unknown; newAuthProof?: unknown }>(request);
  if (
    !body ||
    typeof body.currentAuthProof !== 'string' ||
    typeof body.newAuthProof !== 'string' ||
    !body.currentAuthProof ||
    !body.newAuthProof
  ) {
    return errorResponse(400, 'currentAuthProof and newAuthProof are required.', cors);
  }

  const now = Date.now();
  const attemptKey = `chpw:${clientIp(request)}:${auth.userId}`;
  const limit = await checkRateLimit(env.DB, attemptKey, now);
  if (limit.blocked) {
    return errorResponse(
      429,
      'Too many failed password attempts. Try again later.',
      cors,
      { 'Retry-After': String(limit.retryAfterSec) },
    );
  }

  const user = await getUserFromDb(env.DB, auth.userId);
  if (!user || user.disabled === 1) {
    return errorResponse(401, 'Unauthorized.', cors);
  }

  const valid = await verifyAuthProof(body.currentAuthProof, {
    salt: user.salt,
    hash: user.password_hash,
    iterations: user.iterations,
  });
  if (!valid) {
    await recordFailedAttempt(env.DB, attemptKey, limit.existing, now);
    return errorResponse(401, 'Current password is incorrect.', cors);
  }

  const pwRecord = await createServerPasswordRecord(body.newAuthProof);
  const nextVersion = user.token_version + 1;
  await env.DB.prepare(
    `UPDATE users
     SET salt = ?, password_hash = ?, iterations = ?, token_version = ?, updated_at = ?
     WHERE user_id = ?`,
  )
    .bind(pwRecord.salt, pwRecord.hash, pwRecord.iterations, nextVersion, now, auth.userId)
    .run();

  await clearAttempts(env.DB, attemptKey);
  const { token, expiresAt } = await signJwt(auth.userId, env.JWT_SECRET, undefined, {
    tokenVersion: nextVersion,
    role: auth.role,
  });

  return jsonResponse(
    {
      token,
      userId: auth.userId,
      displayName: user.display_name,
      role: auth.role,
      expiresAt,
    },
    200,
    cors,
  );
}

async function handleLogoutAll(
  env: Env,
  auth: AuthContext,
  cors: Record<string, string>,
): Promise<Response> {
  const now = Date.now();
  await env.DB.prepare(
    'UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE user_id = ?',
  )
    .bind(now, auth.userId)
    .run();
  return jsonResponse({ ok: true }, 200, cors);
}

async function handleAdminListUsers(
  env: Env,
  cors: Record<string, string>,
): Promise<Response> {
  const now = Date.now();
  const [usersRes, invitesRes] = await Promise.all([
    env.DB.prepare(
      `SELECT user_id, display_name, role, disabled, created_at, updated_at
       FROM users
       ORDER BY created_at ASC`,
    ).all<Pick<UserRow, 'user_id' | 'display_name' | 'role' | 'disabled' | 'created_at' | 'updated_at'>>(),
    env.DB.prepare(
      `SELECT code_hash, purpose, suggested_user_id, display_name, role, created_by, created_at, expires_at
       FROM invites
       WHERE used_at IS NULL AND expires_at > ?
       ORDER BY created_at DESC`,
    )
      .bind(now)
      .all<Omit<InviteRow, 'used_at' | 'used_by'>>(),
  ]);

  return jsonResponse(
    {
      users: (usersRes.results ?? []).map(u => ({
        userId: u.user_id,
        displayName: u.display_name,
        role: u.role === 'admin' ? 'admin' : 'user',
        disabled: u.disabled === 1,
        createdAt: u.created_at,
        updatedAt: u.updated_at,
      })),
      invites: (invitesRes.results ?? []).map(inv => ({
        codeHash: inv.code_hash,
        purpose: inv.purpose,
        suggestedUserId: inv.suggested_user_id,
        displayName: inv.display_name,
        role: inv.role === 'admin' ? 'admin' : 'user',
        createdBy: inv.created_by,
        createdAt: inv.created_at,
        expiresAt: inv.expires_at,
      })),
    },
    200,
    cors,
  );
}

async function handleAdminCreateInvite(
  request: Request,
  env: Env,
  auth: AuthContext,
  cors: Record<string, string>,
): Promise<Response> {
  const body = await parseJsonBody<{
    purpose?: unknown;
    suggestedUserId?: unknown;
    displayName?: unknown;
    role?: unknown;
    expiresInHours?: unknown;
  }>(request);

  const purpose: 'register' | 'reset' = body?.purpose === 'reset' ? 'reset' : 'register';
  const role: UserRole = body?.role === 'admin' && purpose === 'register' ? 'admin' : 'user';

  let suggestedUserId: string | null = null;
  if (typeof body?.suggestedUserId === 'string' && body.suggestedUserId.trim()) {
    suggestedUserId = body.suggestedUserId.trim().toLowerCase();
    if (!USER_ID_RE.test(suggestedUserId)) {
      return errorResponse(
        400,
        'suggestedUserId must be 2–32 characters using lowercase letters, numbers, ".", "_", or "-".',
        cors,
      );
    }
  }

  let displayName: string | null = null;
  if (typeof body?.displayName === 'string' && body.displayName.trim()) {
    displayName = cleanDisplayName(body.displayName);
    if (!displayName) {
      return errorResponse(
        400,
        `displayName must be between 1 and ${MAX_DISPLAY_NAME_LEN} characters.`,
        cors,
      );
    }
  }

  if (purpose === 'reset') {
    if (!suggestedUserId) {
      return errorResponse(400, 'Password reset codes require a target userId.', cors);
    }
    const target = await resolveOrPromoteUser(env, suggestedUserId);
    if (!target) {
      return errorResponse(404, `User "${suggestedUserId}" not found.`, cors);
    }
    displayName = target.display_name;
  } else if (suggestedUserId) {
    const existing = await resolveOrPromoteUser(env, suggestedUserId);
    if (existing) {
      return errorResponse(409, `User "${suggestedUserId}" already exists.`, cors);
    }
  }

  const defaultHours =
    purpose === 'reset' ? DEFAULT_RESET_INVITE_HOURS : DEFAULT_REGISTER_INVITE_HOURS;
  let expiresInHours = defaultHours;
  if (body?.expiresInHours !== undefined) {
    const parsed = Number(body.expiresInHours);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > MAX_INVITE_HOURS) {
      return errorResponse(400, `expiresInHours must be between 1 and ${MAX_INVITE_HOURS}.`, cors);
    }
    expiresInHours = Math.floor(parsed);
  }

  const now = Date.now();
  const expiresAt = now + expiresInHours * 60 * 60 * 1000;
  const code = generateInviteCode();
  const codeHash = await sha256Hex(normalizeInviteCode(code));

  await env.DB.prepare(
    `INSERT INTO invites
       (code_hash, purpose, suggested_user_id, display_name, role, created_by, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(codeHash, purpose, suggestedUserId, displayName, role, auth.userId, now, expiresAt)
    .run();

  return jsonResponse(
    {
      code,
      codeHash,
      purpose,
      suggestedUserId,
      displayName,
      role,
      createdBy: auth.userId,
      createdAt: now,
      expiresAt,
    },
    201,
    cors,
  );
}

async function handleAdminRevokeInvite(
  env: Env,
  codeHash: string,
  cors: Record<string, string>,
): Promise<Response> {
  if (!CODE_HASH_RE.test(codeHash)) {
    return errorResponse(400, 'Invalid invite hash.', cors);
  }
  await env.DB.prepare('DELETE FROM invites WHERE code_hash = ? AND used_at IS NULL')
    .bind(codeHash)
    .run();
  return jsonResponse({ codeHash, revoked: true }, 200, cors);
}

async function handleAdminUpdateUser(
  request: Request,
  env: Env,
  targetUserId: string,
  cors: Record<string, string>,
): Promise<Response> {
  const normalizedTarget = targetUserId.trim().toLowerCase();
  const target = await resolveOrPromoteUser(env, normalizedTarget);
  if (!target) {
    return errorResponse(404, `User "${normalizedTarget}" not found.`, cors);
  }

  const body = await parseJsonBody<{
    disabled?: unknown;
    role?: unknown;
    displayName?: unknown;
    revokeSessions?: unknown;
  }>(request);
  if (!body || typeof body !== 'object') {
    return errorResponse(400, 'Invalid JSON body.', cors);
  }

  const nextDisabled =
    typeof body.disabled === 'boolean' ? (body.disabled ? 1 : 0) : target.disabled;
  let nextRole: UserRole = target.role === 'admin' ? 'admin' : 'user';
  if (body.role !== undefined) {
    if (body.role !== 'admin' && body.role !== 'user') {
      return errorResponse(400, 'role must be "admin" or "user".', cors);
    }
    nextRole = body.role;
  }

  let nextDisplayName = target.display_name;
  if (body.displayName !== undefined) {
    const cleaned = cleanDisplayName(body.displayName);
    if (!cleaned) {
      return errorResponse(
        400,
        `displayName must be between 1 and ${MAX_DISPLAY_NAME_LEN} characters.`,
        cors,
      );
    }
    nextDisplayName = cleaned;
  }

  const removingAdmin =
    target.role === 'admin' &&
    target.disabled === 0 &&
    (nextDisabled === 1 || nextRole !== 'admin');
  if (removingAdmin) {
    const activeAdmins = await countActiveAdmins(env.DB);
    if (activeAdmins <= 1) {
      return errorResponse(400, 'Cannot disable or demote the last active admin.', cors);
    }
  }

  const shouldBumpVersion =
    Boolean(body.revokeSessions) ||
    nextDisabled !== target.disabled ||
    nextRole !== target.role;
  const nextVersion = shouldBumpVersion ? target.token_version + 1 : target.token_version;
  const now = Date.now();

  await env.DB.prepare(
    `UPDATE users
     SET display_name = ?, role = ?, disabled = ?, token_version = ?, updated_at = ?
     WHERE user_id = ?`,
  )
    .bind(nextDisplayName, nextRole, nextDisabled, nextVersion, now, normalizedTarget)
    .run();

  return jsonResponse(
    {
      userId: normalizedTarget,
      displayName: nextDisplayName,
      role: nextRole,
      disabled: nextDisabled === 1,
      updatedAt: now,
    },
    200,
    cors,
  );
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

  let serverTime = Date.now();
  if (incoming.length > 0) {
    const maxRow = await env.DB.prepare(
      'SELECT MAX(updated_at) AS max_updated_at FROM sync_chunks WHERE user_id = ? AND app_id = ?',
    )
      .bind(userId, appId)
      .first<{ max_updated_at: number | null }>();
    serverTime = Math.max(serverTime, (maxRow?.max_updated_at ?? 0) + 1);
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

      if (request.method === 'POST' && path === '/auth/register') {
        return await handleRegister(request, env, cors);
      }

      if (request.method === 'POST' && path === '/auth/reset-password') {
        return await handleResetPassword(request, env, cors);
      }

      if (request.method === 'GET' && path === '/auth/me') {
        const auth = await requireAuth(request, env);
        if (!auth) return errorResponse(401, 'Unauthorized.', cors);
        return jsonResponse(
          {
            userId: auth.userId,
            displayName: auth.displayName,
            role: auth.role,
            expiresAt: auth.expiresAt,
          },
          200,
          cors,
        );
      }

      if (request.method === 'PATCH' && path === '/auth/profile') {
        const auth = await requireAuth(request, env);
        if (!auth) return errorResponse(401, 'Unauthorized.', cors);
        return await handleUpdateProfile(request, env, auth, cors);
      }

      if (request.method === 'POST' && path === '/auth/change-password') {
        const auth = await requireAuth(request, env);
        if (!auth) return errorResponse(401, 'Unauthorized.', cors);
        return await handleChangePassword(request, env, auth, cors);
      }

      if (request.method === 'POST' && path === '/auth/logout-all') {
        const auth = await requireAuth(request, env);
        if (!auth) return errorResponse(401, 'Unauthorized.', cors);
        return await handleLogoutAll(env, auth, cors);
      }

      if (request.method === 'POST' && path === '/auth/refresh') {
        const auth = await requireAuth(request, env);
        if (!auth) return errorResponse(401, 'Unauthorized.', cors);
        const { token, expiresAt } = await signJwt(auth.userId, env.JWT_SECRET, undefined, {
          tokenVersion: auth.tokenVersion,
          role: auth.role,
        });
        return jsonResponse(
          {
            token,
            userId: auth.userId,
            displayName: auth.displayName,
            role: auth.role,
            expiresAt,
          },
          200,
          cors,
        );
      }

      if (path === '/admin/users' && request.method === 'GET') {
        const auth = await requireAuth(request, env);
        if (!auth) return errorResponse(401, 'Unauthorized.', cors);
        if (auth.role !== 'admin') return errorResponse(403, 'Admin access required.', cors);
        return await handleAdminListUsers(env, cors);
      }

      if (path === '/admin/invites' && request.method === 'POST') {
        const auth = await requireAuth(request, env);
        if (!auth) return errorResponse(401, 'Unauthorized.', cors);
        if (auth.role !== 'admin') return errorResponse(403, 'Admin access required.', cors);
        return await handleAdminCreateInvite(request, env, auth, cors);
      }

      const inviteDelMatch = path.match(/^\/admin\/invites\/([a-f0-9]{64})$/);
      if (inviteDelMatch && request.method === 'DELETE') {
        const auth = await requireAuth(request, env);
        if (!auth) return errorResponse(401, 'Unauthorized.', cors);
        if (auth.role !== 'admin') return errorResponse(403, 'Admin access required.', cors);
        return await handleAdminRevokeInvite(env, inviteDelMatch[1], cors);
      }

      const adminUserMatch = path.match(/^\/admin\/users\/([^/]+)$/);
      if (adminUserMatch && request.method === 'PATCH') {
        const auth = await requireAuth(request, env);
        if (!auth) return errorResponse(401, 'Unauthorized.', cors);
        if (auth.role !== 'admin') return errorResponse(403, 'Admin access required.', cors);
        return await handleAdminUpdateUser(
          request,
          env,
          decodeURIComponent(adminUserMatch[1]),
          cors,
        );
      }

      const chunksMatch = path.match(/^\/sync\/([a-z0-9-]+)\/chunks$/);
      if (chunksMatch) {
        const auth = await requireAuth(request, env);
        if (!auth) return errorResponse(401, 'Unauthorized.', cors);

        const appId = chunksMatch[1];
        if (!ALLOWED_APPS.has(appId)) {
          return errorResponse(400, `Unsupported appId: ${appId}`, cors);
        }

        if (request.method === 'GET') {
          return await handlePullChunks(request, env, auth.userId, appId, url, cors);
        }
        if (request.method === 'PUT') {
          return await handlePushChunks(request, env, auth.userId, appId, cors);
        }
      }

      const appDeleteMatch = path.match(/^\/sync\/([a-z0-9-]+)$/);
      if (appDeleteMatch && request.method === 'DELETE') {
        const auth = await requireAuth(request, env);
        if (!auth) return errorResponse(401, 'Unauthorized.', cors);

        const appId = appDeleteMatch[1];
        if (!ALLOWED_APPS.has(appId)) {
          return errorResponse(400, `Unsupported appId: ${appId}`, cors);
        }

        await env.DB.prepare('DELETE FROM sync_chunks WHERE user_id = ? AND app_id = ?')
          .bind(auth.userId, appId)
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
