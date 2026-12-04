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
        return { success: true };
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
  const proof = await deriveClientAuthProof('rajes', 'correct-horse-battery-staple');
  const salt = base64Encode(globalThis.crypto.getRandomValues(new Uint8Array(16)));
  const hash = base64Encode(await deriveServerHash(proof, salt, SERVER_PBKDF2_ITERATIONS));

  return {
    DB: createMockD1(),
    AUTH_USERS_JSON: JSON.stringify({
      rajes: { salt, hash, iterations: SERVER_PBKDF2_ITERATIONS },
    }),
    JWT_SECRET: 'test-jwt-secret-with-plenty-of-entropy-123456',
    ALLOWED_ORIGINS: 'https://rajeswarandhandapani.com',
    ALLOW_LOCALHOST: 'true',
  };
}

test('crypto: verifies matching proof and rejects wrong password or user', async () => {
  const proof = await deriveClientAuthProof('Rajes', 'my-secret-pw');
  const salt = base64Encode(new Uint8Array(16).fill(7));
  const hash = base64Encode(await deriveServerHash(proof, salt, SERVER_PBKDF2_ITERATIONS));
  const record = { salt, hash, iterations: SERVER_PBKDF2_ITERATIONS };

  assert.equal(await verifyAuthProof(proof, record), true);
  const wrongProof = await deriveClientAuthProof('rajes', 'wrong-pw');
  assert.equal(await verifyAuthProof(wrongProof, record), false);
  assert.equal(await verifyAuthProof(proof, undefined), false);
});

test('crypto: JWT sign/verify handles valid, tampered, and expired tokens', async () => {
  const secret = 'jwt-secret-key';
  const { token, expiresAt } = await signJwt('rajes', secret, 60);
  assert.ok(expiresAt > Date.now());

  const claims = await verifyJwt(token, secret);
  assert.equal(claims?.sub, 'rajes');

  const tampered = `${token.slice(0, -2)}xx`;
  assert.equal(await verifyJwt(tampered, secret), null);
  assert.equal(await verifyJwt(token, 'other-secret'), null);

  const farFuture = Math.floor(Date.now() / 1000) + 120;
  assert.equal(await verifyJwt(token, secret, farFuture), null);
});

test('worker: CORS allows trusted origins and omits untrusted ones', async () => {
  const env = await createTestEnv();

  const okProd = await worker.fetch(
    new Request('https://sync.example.workers.dev/health', {
      headers: { Origin: 'https://rajeswarandhandapani.com' },
    }),
    env,
  );
  assert.equal(okProd.status, 200);
  assert.equal(okProd.headers.get('Access-Control-Allow-Origin'), 'https://rajeswarandhandapani.com');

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

test('worker: auth lifecycle, chunk push/pull, validation, and delete', async () => {
  const env = await createTestEnv();
  const proof = await deriveClientAuthProof('rajes', 'correct-horse-battery-staple');

  const loginRes = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4' },
      body: JSON.stringify({ userId: 'Rajes', authProof: proof }),
    }),
    env,
  );
  assert.equal(loginRes.status, 200);
  const loginJson = await loginRes.json();
  assert.equal(loginJson.userId, 'rajes');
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
  assert.equal((await meRes.json()).userId, 'rajes');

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

test('worker: rate-limits repeated failed logins', async () => {
  const env = await createTestEnv();
  const badProof = await deriveClientAuthProof('rajes', 'nope');

  for (let i = 0; i < 10; i++) {
    const res = await worker.fetch(
      new Request('https://sync.example.workers.dev/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '9.9.9.9' },
        body: JSON.stringify({ userId: 'rajes', authProof: badProof }),
      }),
      env,
    );
    assert.equal(res.status, 401);
  }

  const blocked = await worker.fetch(
    new Request('https://sync.example.workers.dev/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '9.9.9.9' },
      body: JSON.stringify({ userId: 'rajes', authProof: badProof }),
    }),
    env,
  );
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('Retry-After')) > 0);
});
