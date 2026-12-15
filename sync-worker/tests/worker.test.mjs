import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SERVER_PBKDF2_ITERATIONS,
  base64Encode,
  deriveClientAuthProof,
  deriveServerHash,
  signJwt,
  verifyAuthProof,
  verifyJwt,
} from '../src/crypto.ts';
import worker from '../src/index.ts';

function createMockD1() {
  const chunks = new Map();
  const attempts = new Map();
  const users = new Map();
  const invites = new Map();

  function makeStmt(sql, params = []) {
    const normalizedSql = sql.replace(/\s+/g, ' ').trim();
    return {
      _sql: normalizedSql,
      _params: params,
      bind(...args) {
        return makeStmt(normalizedSql, args);
      },
      async first() {
        if (normalizedSql.startsWith('SELECT fail_count, window_start FROM login_attempts')) {
          return attempts.get(params[0]) ?? null;
        }
        if (normalizedSql.startsWith('SELECT user_id, display_name, role, salt, password_hash')) {
          const row = users.get(params[0]);
          return row ? { ...row } : null;
        }
        if (normalizedSql.startsWith("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND disabled = 0")) {
          let cnt = 0;
          for (const u of users.values()) {
            if (u.role === 'admin' && u.disabled === 0) cnt++;
          }
          return { cnt };
        }
        if (normalizedSql.startsWith('SELECT MAX(updated_at) AS max_updated_at FROM sync_chunks')) {
          const [userId, appId] = params;
          let max = null;
          for (const row of chunks.values()) {
            if (row.user_id === userId && row.app_id === appId) {
              max = max === null ? row.updated_at : Math.max(max, row.updated_at);
            }
          }
          return { max_updated_at: max };
        }
        if (normalizedSql.startsWith('SELECT code_hash, purpose, suggested_user_id')) {
          const inv = invites.get(params[0]);
          return inv ? { ...inv } : null;
        }
        return null;
      },
      async all() {
        if (normalizedSql.includes('FROM sync_chunks')) {
          const [userId, appId, since] = params;
          const rows = [];
          for (const row of chunks.values()) {
            if (row.user_id === userId && row.app_id === appId && row.updated_at > since) {
              rows.push({ ...row });
            }
          }
          rows.sort((a, b) => a.updated_at - b.updated_at);
          return { results: rows, success: true };
        }
        if (normalizedSql.startsWith('SELECT user_id, display_name, role, disabled, created_at, updated_at FROM users')) {
          const rows = Array.from(users.values())
            .sort((a, b) => a.created_at - b.created_at)
            .map(u => ({
              user_id: u.user_id,
              display_name: u.display_name,
              role: u.role,
              disabled: u.disabled,
              created_at: u.created_at,
              updated_at: u.updated_at,
            }));
          return { results: rows, success: true };
        }
        if (normalizedSql.includes('FROM invites WHERE used_at IS NULL AND expires_at > ?')) {
          const [now] = params;
          const rows = Array.from(invites.values())
            .filter(i => i.used_at === null && i.expires_at > now)
            .sort((a, b) => b.created_at - a.created_at)
            .map(i => ({ ...i }));
          return { results: rows, success: true };
        }
        return { results: [], success: true };
      },
      async run() {
        if (normalizedSql.startsWith('INSERT INTO login_attempts')) {
          const [key, windowStart] = params;
          attempts.set(key, { fail_count: 1, window_start: windowStart });
        } else if (normalizedSql.startsWith('UPDATE login_attempts SET fail_count')) {
          const [count, key] = params;
          const cur = attempts.get(key);
          if (cur) cur.fail_count = count;
        } else if (normalizedSql.startsWith('DELETE FROM login_attempts')) {
          attempts.delete(params[0]);
        } else if (normalizedSql.startsWith('INSERT OR IGNORE INTO users')) {
          const [userId, displayName, role, salt, hash, iterations, createdAt, updatedAt] = params;
          if (!users.has(userId)) {
            users.set(userId, {
              user_id: userId,
              display_name: displayName,
              role,
              salt,
              password_hash: hash,
              iterations,
              token_version: 1,
              disabled: 0,
              created_at: createdAt,
              updated_at: updatedAt,
            });
          }
        } else if (normalizedSql.startsWith('INSERT INTO users')) {
          const [userId, displayName, role, salt, hash, iterations, createdAt, updatedAt] = params;
          users.set(userId, {
            user_id: userId,
            display_name: displayName,
            role,
            salt,
            password_hash: hash,
            iterations,
            token_version: 1,
            disabled: 0,
            created_at: createdAt,
            updated_at: updatedAt,
          });
        } else if (normalizedSql.startsWith('UPDATE users SET display_name = ?, updated_at = ? WHERE user_id = ?')) {
          const [displayName, updatedAt, userId] = params;
          const u = users.get(userId);
          if (u) {
            u.display_name = displayName;
            u.updated_at = updatedAt;
          }
        } else if (normalizedSql.startsWith('UPDATE users SET salt = ?, password_hash = ?, iterations = ?, token_version = ?, updated_at = ? WHERE user_id = ?')) {
          const [salt, hash, iterations, tv, updatedAt, userId] = params;
          const u = users.get(userId);
          if (u) {
            u.salt = salt;
            u.password_hash = hash;
            u.iterations = iterations;
            u.token_version = tv;
            u.updated_at = updatedAt;
          }
        } else if (normalizedSql.startsWith('UPDATE users SET token_version = token_version + 1, updated_at = ? WHERE user_id = ?')) {
          const [updatedAt, userId] = params;
          const u = users.get(userId);
          if (u) {
            u.token_version += 1;
            u.updated_at = updatedAt;
          }
        } else if (normalizedSql.startsWith('UPDATE users SET display_name = ?, role = ?, disabled = ?, token_version = ?, updated_at = ? WHERE user_id = ?')) {
          const [displayName, role, disabled, tv, updatedAt, userId] = params;
          const u = users.get(userId);
          if (u) {
            u.display_name = displayName;
            u.role = role;
            u.disabled = disabled;
            u.token_version = tv;
            u.updated_at = updatedAt;
          }
        } else if (normalizedSql.startsWith('INSERT INTO invites')) {
          const [codeHash, purpose, suggestedUserId, displayName, role, createdBy, createdAt, expiresAt] = params;
          invites.set(codeHash, {
            code_hash: codeHash,
            purpose,
            suggested_user_id: suggestedUserId,
            display_name: displayName,
            role,
            created_by: createdBy,
            created_at: createdAt,
            expires_at: expiresAt,
            used_at: null,
            used_by: null,
          });
        } else if (normalizedSql.startsWith('UPDATE invites SET used_at = ?, used_by = ? WHERE code_hash = ? AND used_at IS NULL')) {
          const [usedAt, usedBy, codeHash] = params;
          const inv = invites.get(codeHash);
          if (inv && inv.used_at === null) {
            inv.used_at = usedAt;
            inv.used_by = usedBy;
            return { success: true, meta: { changes: 1 } };
          }
          return { success: true, meta: { changes: 0 } };
        } else if (normalizedSql.startsWith('DELETE FROM invites WHERE code_hash = ? AND used_at IS NULL')) {
          const inv = invites.get(params[0]);
          if (inv && inv.used_at === null) invites.delete(params[0]);
        } else if (normalizedSql.startsWith('INSERT INTO sync_chunks')) {
          const [userId, appId, chunkId, payload, encrypted, updatedAt, deleted] = params;
          const k = `${userId}:${appId}:${chunkId}`;
          chunks.set(k, {
            user_id: userId,
            app_id: appId,
            chunk_id: chunkId,
            payload,
            encrypted,
            updated_at: updatedAt,
            deleted,
          });
        } else if (normalizedSql.startsWith('DELETE FROM sync_chunks')) {
          const [userId, appId] = params;
          for (const [k, row] of chunks.entries()) {
            if (row.user_id === userId && row.app_id === appId) {
              chunks.delete(k);
            }
          }
        }
        return { success: true, meta: { changes: 1 } };
      },
    };
  }

  return {
    prepare(sql) {
      return makeStmt(sql);
    },
    async batch(stmts) {
      const results = [];
      for (const s of stmts) {
        results.push(await s.run());
      }
      return results;
    },
  };
}

async function createTestEnv() {
  const proof = await deriveClientAuthProof('alex', 'correct-horse-battery-staple');
  const salt = base64Encode(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const hash = base64Encode(await deriveServerHash(proof, salt, SERVER_PBKDF2_ITERATIONS));

  return {
    DB: createMockD1(),
    AUTH_USERS_JSON: JSON.stringify({
      alex: { salt, hash, iterations: SERVER_PBKDF2_ITERATIONS },
    }),
    JWT_SECRET: 'test-jwt-secret-with-plenty-of-entropy-123456',
    ALLOWED_ORIGINS: 'https://rajeswarandhandapani.com',
    ALLOW_LOCALHOST: 'true',
  };
}

test('crypto: verifies matching proof and rejects wrong password or user', async () => {
  const proof = await deriveClientAuthProof('Alex', 'my-secret-pw');
  const salt = base64Encode(new Uint8Array(16).fill(7));
  const hash = base64Encode(await deriveServerHash(proof, salt, SERVER_PBKDF2_ITERATIONS));
  const record = { salt, hash, iterations: SERVER_PBKDF2_ITERATIONS };

  assert.equal(await verifyAuthProof(proof, record), true);
  const wrongProof = await deriveClientAuthProof('alex', 'wrong-pw');
  assert.equal(await verifyAuthProof(wrongProof, record), false);
  assert.equal(await verifyAuthProof(proof, undefined), false);
});

test('crypto: JWT sign/verify handles valid, tampered, expired, and tokenVersion claims', async () => {
  const secret = 'jwt-secret-key';
  const { token, expiresAt } = await signJwt('alex', secret, 60, { tokenVersion: 3, role: 'admin' });
  assert.ok(expiresAt > Date.now());

  const claims = await verifyJwt(token, secret);
  assert.equal(claims?.sub, 'alex');
  assert.equal(claims?.tv, 3);
  assert.equal(claims?.role, 'admin');

  const tampered = `${token.slice(0, -2)}xx`;
  assert.equal(await verifyJwt(tampered, secret), null);
  assert.equal(await verifyJwt(token, 'other-secret'), null);

  const farFuture = Math.floor(Date.now() / 1000) + 120;
  assert.equal(await verifyJwt(token, secret, farFuture), null);
});

test('worker: CORS allows trusted origins, PATCH method, and omits untrusted origins', async () => {
  const env = await createTestEnv();

  const okProd = await worker.fetch(
    new Request('https://sync.example.workers.dev/health', {
      headers: { Origin: 'https://rajeswarandhandapani.com' },
    }),
    env,
  );
  assert.equal(okProd.status, 200);
  assert.equal(okProd.headers.get('Access-Control-Allow-Origin'), 'https://rajeswarandhandapani.com');
  assert.match(okProd.headers.get('Access-Control-Allow-Methods') ?? '', /PATCH/);

  const okLocal = await worker.fetch(
    new Request('https://sync.example.workers.dev/health', {
      headers: { Origin: 'http://localhost:4184' },
    }),
    env,
  );
  assert.equal(okLocal.headers.get('Access-Control-Allow-Origin'), 'http://localhost:4184');

  const evil = await worker.fetch(
    new Request('https://sync.example.workers.dev/health', {
      headers: { Origin: 'https://evil.example' },
    }),
    env,
  );
  assert.equal(evil.headers.get('Access-Control-Allow-Origin'), null);
});

test('worker: auth lifecycle, legacy auto-promotion, chunk push/pull, validation, and delete', async () => {
  const env = await createTestEnv();
  const proof = await deriveClientAuthProof('alex', 'correct-horse-battery-staple');

  const loginRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
      body: JSON.stringify({ userId: 'Alex', authProof: proof }),
    }),
    env,
  );
  assert.equal(loginRes.status, 200);
  const loginJson = await loginRes.json();
  assert.equal(loginJson.userId, 'alex');
  assert.equal(loginJson.displayName, 'Alex');
  assert.equal(loginJson.role, 'admin');
  assert.ok(loginJson.token);

  const authHeaders = {
    Authorization: `Bearer ${loginJson.token}`,
    'Content-Type': 'application/json',
  };

  const meRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/me', { headers: authHeaders }),
    env,
  );
  assert.equal(meRes.status, 200);
  const meJson = await meRes.json();
  assert.equal(meJson.userId, 'alex');
  assert.equal(meJson.displayName, 'Alex');
  assert.equal(meJson.role, 'admin');

  const unauthRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/sync/workout-tracker/chunks'),
    env,
  );
  assert.equal(unauthRes.status, 401);

  const badAppRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/sync/unknown-app/chunks', {
      headers: authHeaders,
    }),
    env,
  );
  assert.equal(badAppRes.status, 400);

  const tooBigRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/sync/workout-tracker/chunks', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        chunks: [{ chunkId: 'days-2026-12', payload: 'x'.repeat(524_289) }],
      }),
    }),
    env,
  );
  assert.equal(tooBigRes.status, 413);

  const pushRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/sync/workout-tracker/chunks', {
      method: 'PUT',
      headers: authHeaders,
      body: JSON.stringify({
        chunks: [
          { chunkId: 'days-2026-12', payload: '{"days":[]}', encrypted: false, deleted: false },
          { chunkId: 'settings', payload: '{"unit":"kg"}', encrypted: false, deleted: false },
        ],
      }),
    }),
    env,
  );
  assert.equal(pushRes.status, 200);
  const pushJson = await pushRes.json();
  assert.equal(pushJson.saved, 2);

  const pullRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/sync/workout-tracker/chunks?since=0', {
      headers: authHeaders,
    }),
    env,
  );
  assert.equal(pullRes.status, 200);
  const pullJson = await pullRes.json();
  assert.equal(pullJson.chunks.length, 2);

  const deltaRes = await worker.fetch(
    new Request(
      `https://sync.example.workers.dev/sync/workout-tracker/chunks?since=${pullJson.cursor}`,
      { headers: authHeaders },
    ),
    env,
  );
  assert.equal(deltaRes.status, 200);
  assert.equal((await deltaRes.json()).chunks.length, 0);

  const delRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/sync/workout-tracker', {
      method: 'DELETE',
      headers: authHeaders,
    }),
    env,
  );
  assert.equal(delRes.status, 200);

  const afterDelRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/sync/workout-tracker/chunks?since=0', {
      headers: authHeaders,
    }),
    env,
  );
  assert.equal((await afterDelRes.json()).chunks.length, 0);
});

test('worker: multi-user invites, profile update, password change revocation, reset code, admin RBAC, and sync isolation', async () => {
  const env = await createTestEnv();

  // 1. Admin logs in (auto-promoted from AUTH_USERS_JSON)
  const adminProof = await deriveClientAuthProof('alex', 'correct-horse-battery-staple');
  const adminLogin = await (
    await worker.fetch(
      new Request('https://sync.example.workers.dev/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'alex', authProof: adminProof }),
      }),
      env,
    )
  ).json();
  const adminHeaders = {
    Authorization: `Bearer ${adminLogin.token}`,
    'Content-Type': 'application/json',
  };

  // 2. Admin creates an invite for Maya
  const inviteRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/admin/invites', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ suggestedUserId: 'maya', displayName: 'Maya K.' }),
    }),
    env,
  );
  assert.equal(inviteRes.status, 201);
  const invite = await inviteRes.json();
  assert.ok(invite.code);
  assert.equal(invite.suggestedUserId, 'maya');

  // Wrong userId rejected for reserved invite
  const wrongUserReg = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inviteCode: invite.code,
        userId: 'other',
        displayName: 'Other',
        authProof: await deriveClientAuthProof('other', 'pw-12345'),
      }),
    }),
    env,
  );
  assert.equal(wrongUserReg.status, 400);

  // 3. Maya redeems invite
  const mayaPw1 = 'maya-first-password';
  const mayaProof1 = await deriveClientAuthProof('maya', mayaPw1);
  const regRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inviteCode: invite.code,
        userId: 'maya',
        displayName: 'Maya K.',
        authProof: mayaProof1,
      }),
    }),
    env,
  );
  assert.equal(regRes.status, 201);
  const mayaSession1 = await regRes.json();
  assert.equal(mayaSession1.userId, 'maya');
  assert.equal(mayaSession1.displayName, 'Maya K.');
  assert.equal(mayaSession1.role, 'user');

  // Reusing invite fails
  const reuseRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inviteCode: invite.code,
        userId: 'maya2',
        authProof: await deriveClientAuthProof('maya2', 'pw-12345'),
      }),
    }),
    env,
  );
  assert.equal(reuseRes.status, 400);

  // Non-admin blocked from admin routes
  const mayaHeaders1 = {
    Authorization: `Bearer ${mayaSession1.token}`,
    'Content-Type': 'application/json',
  };
  const forbiddenRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/admin/users', { headers: mayaHeaders1 }),
    env,
  );
  assert.equal(forbiddenRes.status, 403);

  // 4. Cross-user sync isolation: Alex pushes chunks, Maya sees none of them
  await worker.fetch(
    new Request('https://sync.example.workers.dev/sync/daily-planner/chunks', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        chunks: [{ chunkId: 'settings', payload: '{"owner":"alex"}' }],
      }),
    }),
    env,
  );
  const mayaPull = await (
    await worker.fetch(
      new Request('https://sync.example.workers.dev/sync/daily-planner/chunks?since=0', {
        headers: mayaHeaders1,
      }),
      env,
    )
  ).json();
  assert.equal(mayaPull.chunks.length, 0);

  // 5. Maya updates display name
  const profileRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/profile', {
      method: 'PATCH',
      headers: mayaHeaders1,
      body: JSON.stringify({ displayName: 'Maya' }),
    }),
    env,
  );
  assert.equal(profileRes.status, 200);
  assert.equal((await profileRes.json()).displayName, 'Maya');

  // 6. Maya changes password -> old JWT immediately rejected with 401, new JWT works
  const mayaPw2 = 'maya-second-password';
  const mayaProof2 = await deriveClientAuthProof('maya', mayaPw2);
  const chpwRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/change-password', {
      method: 'POST',
      headers: mayaHeaders1,
      body: JSON.stringify({ currentAuthProof: mayaProof1, newAuthProof: mayaProof2 }),
    }),
    env,
  );
  assert.equal(chpwRes.status, 200);
  const mayaSession2 = await chpwRes.json();
  assert.ok(mayaSession2.token);

  const oldTokenMe = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/me', { headers: mayaHeaders1 }),
    env,
  );
  assert.equal(oldTokenMe.status, 401);

  const mayaHeaders2 = {
    Authorization: `Bearer ${mayaSession2.token}`,
    'Content-Type': 'application/json',
  };
  const newTokenMe = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/me', { headers: mayaHeaders2 }),
    env,
  );
  assert.equal(newTokenMe.status, 200);
  assert.equal((await newTokenMe.json()).displayName, 'Maya');

  // 7. Admin generates a password reset code for Maya and Maya resets password
  const resetInviteRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/admin/invites', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ purpose: 'reset', suggestedUserId: 'maya' }),
    }),
    env,
  );
  assert.equal(resetInviteRes.status, 201);
  const resetInvite = await resetInviteRes.json();

  const mayaProof3 = await deriveClientAuthProof('maya', 'maya-third-password');
  const resetRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: resetInvite.code,
        userId: 'maya',
        newAuthProof: mayaProof3,
      }),
    }),
    env,
  );
  assert.equal(resetRes.status, 200);
  const mayaSession3 = await resetRes.json();

  // Previous JWT (session2) is revoked after reset
  assert.equal(
    (
      await worker.fetch(
        new Request('https://sync.example.workers.dev/auth/me', { headers: mayaHeaders2 }),
        env,
      )
    ).status,
    401,
  );

  // 8. Admin disables Maya -> active JWT rejected & login returns 403
  const disableRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/admin/users/maya', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ disabled: true }),
    }),
    env,
  );
  assert.equal(disableRes.status, 200);
  assert.equal(
    (
      await worker.fetch(
        new Request('https://sync.example.workers.dev/auth/me', {
          headers: { Authorization: `Bearer ${mayaSession3.token}` },
        }),
        env,
      )
    ).status,
    401,
  );
  const disabledLogin = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'maya', authProof: mayaProof3 }),
    }),
    env,
  );
  assert.equal(disabledLogin.status, 403);

  // 9. Last active admin cannot disable themselves
  const selfDisable = await worker.fetch(
    new Request('https://sync.example.workers.dev/admin/users/alex', {
      method: 'PATCH',
      headers: adminHeaders,
      body: JSON.stringify({ disabled: true }),
    }),
    env,
  );
  assert.equal(selfDisable.status, 400);

  // 10. Logout-all revokes current admin JWT
  const logoutAllRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/logout-all', {
      method: 'POST',
      headers: adminHeaders,
    }),
    env,
  );
  assert.equal(logoutAllRes.status, 200);
  const adminAfterLogoutAll = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/me', { headers: adminHeaders }),
    env,
  );
  assert.equal(adminAfterLogoutAll.status, 401);
});

test('worker: rate-limits repeated failed logins', async () => {
  const env = await createTestEnv();
  const badProof = await deriveClientAuthProof('alex', 'nope');

  for (let i = 0; i < 10; i++) {
    const res = await worker.fetch(
      new Request('https://sync.example.workers.dev/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '9.9.9.9' },
        body: JSON.stringify({ userId: 'alex', authProof: badProof }),
      }),
      env,
    );
    assert.equal(res.status, 401);
  }

  const blocked = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '9.9.9.9' },
      body: JSON.stringify({ userId: 'alex', authProof: badProof }),
    }),
    env,
  );
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0);
});

test('worker: assigns strictly monotonic updated_at across back-to-back pushes in the same millisecond', async () => {
  const env = await createTestEnv();
  const proof = await deriveClientAuthProof('alex', 'correct-horse-battery-staple');
  const loginRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'alex', authProof: proof }),
    }),
    env,
  );
  assert.equal(loginRes.status, 200);
  const { token } = await loginRes.json();
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  const push1 = await (
    await worker.fetch(
      new Request('https://sync.example.workers.dev/sync/daily-planner/chunks', {
        method: 'PUT',
        headers,
        body: JSON.stringify({ chunks: [{ chunkId: 'tasks-2026-12', payload: '{"a":1}' }] }),
      }),
      env,
    )
  ).json();

  const push2 = await (
    await worker.fetch(
      new Request('https://sync.example.workers.dev/sync/daily-planner/chunks', {
        method: 'PUT',
        headers,
        body: JSON.stringify({ chunks: [{ chunkId: 'days-2026-12', payload: '{"b":2}' }] }),
      }),
      env,
    )
  ).json();

  assert.ok(push2.serverTime > push1.serverTime, 'second push must get a strictly higher timestamp');

  const pullAfterFirst = await (
    await worker.fetch(
      new Request(`https://sync.example.workers.dev/sync/daily-planner/chunks?since=${push1.serverTime}`, {
        headers,
      }),
      env,
    )
  ).json();
  assert.deepEqual(
    pullAfterFirst.chunks.map(c => c.chunkId),
    ['days-2026-12'],
  );
});
