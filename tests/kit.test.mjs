import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  addDays, createDateFormatters, daysBetween, fromIso, mondayOf, nextMonday, toIso, weekDates, weekdayOf,
} from '../kit/dates.ts';
import { makeCalendar, reminderDue } from '../kit/ics.ts';
import { barPath, niceScale } from '../kit/chart-kit.ts';
import { decryptJson, deriveAuthProof, encryptJson } from '../kit/crypto.ts';
import {
  changeCloudPassword,
  computeNextSyncCursor,
  computeRemainingDirtyChunks,
  createAdminInvite,
  deleteCloudAppBackup,
  filterChunksToPush,
  formatGreeting,
  listAdminUsers,
  loginToCloud,
  logoutAllCloudSessions,
  mergeRecordMap,
  pullCloudChunks,
  pushCloudChunks,
  reconcileLocalOwnerAction,
  registerWithInvite,
  updateCloudProfile,
} from '../kit/cloud-sync.ts';
import { deriveClientAuthProof } from '../sync-worker/src/crypto.ts';

const require = createRequire(import.meta.url);
const { inspectApp, syncNgKit } = require('../bin/sync-ng-kit.cjs');
const { wireAngularPwa } = require('../bin/new-ng-pwa.cjs');

describe('kit/dates.ts', () => {
  it('handles DST transitions safely using local noon', () => {
    const d = fromIso('2026-11-01'); // US DST fallback Sunday
    assert.equal(d.getHours(), 12);
    assert.equal(addDays('2026-11-01', 1), '2026-11-02');
    assert.equal(addDays('2026-03-08', -1), '2026-03-07');
    assert.equal(daysBetween('2026-11-01', '2026-11-08'), 7);
    assert.equal(weekdayOf('2026-11-16'), 1); // Monday
    assert.equal(mondayOf('2026-11-19'), '2026-11-16');
    assert.equal(nextMonday('2026-11-16'), '2026-11-16');
    assert.equal(nextMonday('2026-11-18'), '2026-11-23');
    assert.equal(weekDates('2026-11-16').length, 7);
    assert.equal(toIso(fromIso('2026-02-28')), '2026-02-28');
    const fmt = createDateFormatters('en-US');
    assert.match(fmt.longDate('2026-11-16'), /Nov.*16/);
  });
});

describe('kit/ics.ts', () => {
  it('evaluates reminder schedule and generates valid RFC 5545 calendar', () => {
    const rem = { enabled: true, time: '18:30', days: [1, 3, 5] };
    assert.equal(reminderDue({ reminder: rem, date: '2026-11-16', nowTime: '18:29', isDone: false }), false);
    assert.equal(reminderDue({ reminder: rem, date: '2026-11-16', nowTime: '18:30', isDone: false }), true);
    assert.equal(reminderDue({ reminder: rem, date: '2026-11-16', nowTime: '19:00', isDone: true }), false);
    assert.equal(reminderDue({ reminder: rem, date: '2026-11-16', nowTime: '19:00', lastSent: '2026-11-16' }), false);
    assert.equal(reminderDue({ reminder: rem, date: '2026-11-17', nowTime: '19:00', isDone: false }), false);

    const ics = makeCalendar({
      prodId: '-//Test App//EN',
      uidPrefix: 'test-app',
      startDate: '2026-11-16',
      today: '2026-11-16',
      time: '18:30',
      durationMin: 25,
      days: [1],
      weeks: 12,
      eventFor: iso => ({ title: `Practice ${iso}`, body: 'Focus time' }),
    });
    assert.match(ics, /^BEGIN:VCALENDAR/);
    assert.match(ics, /DTSTART:20261116T183000/);
    assert.match(ics, /RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=12/);
    assert.match(ics, /SUMMARY:Practice 2026-11-16/);
    assert.match(ics, /END:VCALENDAR$/);
  });
});

describe('kit/chart-kit.ts', () => {
  it('builds SVG bar paths and readable axis scales', () => {
    const d = barPath(10, 180, 60, 20, 4);
    assert.match(d, /^M10,180V/);
    assert.match(d, /V180Z$/);
    const scale = niceScale(160);
    assert.ok(scale.top >= 160);
    assert.ok(scale.step > 0);
  });
});

describe('sync-ng-kit & new-ng-pwa CLI', () => {
  it('wires, verifies, detects drift, and repairs vendored kit files', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-pwa-kit-test-'));
    try {
      const appDir = path.join(tmp, 'sample-ng-app');
      wireAngularPwa([appDir, '--name', 'Sample Angular App', '--port', '4199']);

      assert.ok(fs.existsSync(path.join(appDir, 'angular-pwa-kit.json')));
      assert.ok(fs.existsSync(path.join(appDir, '.postcssrc.json')));
      assert.ok(fs.existsSync(path.join(appDir, '.github', 'workflows', 'deploy.yml')));
      assert.ok(fs.existsSync(path.join(appDir, 'src', 'app', 'kit', 'theme.css')));
      assert.ok(fs.existsSync(path.join(appDir, 'src', 'app', 'kit', 'timer.service.ts')));
      assert.ok(fs.readFileSync(path.join(appDir, 'src', 'app', 'kit', 'fonts', 'anek-tamil.woff2')).equals(
        fs.readFileSync(new URL('../kit/fonts/anek-tamil.woff2', import.meta.url)),
      ), 'font files are copied byte for byte');
      assert.equal(inspectApp(appDir).drift.length, 0);

      // Check mode passes cleanly
      assert.equal(syncNgKit(['--app', appDir, '--check']).driftedApps, 0);

      // Introduce drift in one vendored file
      const drifted = path.join(appDir, 'src', 'app', 'kit', 'dates.ts');
      fs.writeFileSync(drifted, '// local edit\n');
      assert.equal(inspectApp(appDir).drift.length, 1);
      assert.throws(() => syncNgKit(['--app', appDir, '--check']), /outdated vendored Angular kit/);

      // Repair drift cleanly
      assert.equal(syncNgKit(['--app', appDir]).driftedApps, 1);
      assert.equal(inspectApp(appDir).drift.length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('kit/crypto.ts', () => {
  it('derives the exact same authProof as sync-worker and round-trips AES-GCM JSON', async () => {
    const kitProof = await deriveAuthProof(' Alex ', 'correct-horse-battery-staple');
    const workerProof = await deriveClientAuthProof('alex', 'correct-horse-battery-staple');
    assert.equal(kitProof, workerProof);

    const payload = { tx: [{ id: '1', amount: 42.5 }], updatedAt: 1700000000000 };
    const cipher = await encryptJson(payload, 'vault-passphrase', 5000);
    const decrypted = await decryptJson(cipher, 'vault-passphrase');
    assert.deepEqual(decrypted, payload);

    await assert.rejects(() => decryptJson(cipher, 'wrong-passphrase'), /Wrong encryption passphrase/);
  });
});

describe('kit/cloud-sync.ts', () => {
  it('handles login, pull, batched push (105 chunks -> 2 PUTs), and delete', async () => {
    const calls = [];
    const mockFetch = async (url, init = {}) => {
      calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith('/auth/login')) {
        return new Response(JSON.stringify({ token: 'jwt-123', userId: 'alex', expiresAt: 9999999999999 }), { status: 200 });
      }
      if (url.includes('/sync/workout-tracker/chunks?since=100')) {
        return new Response(
          JSON.stringify({
            appId: 'workout-tracker',
            serverTime: 500,
            cursor: 500,
            chunks: [{ chunkId: 'settings', payload: '{"rest":75}', encrypted: false, updatedAt: 500, deleted: false }],
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/sync/workout-tracker/chunks') && init.method === 'PUT') {
        return new Response(
          JSON.stringify({ appId: 'workout-tracker', serverTime: 600, saved: JSON.parse(init.body).chunks.length }),
          { status: 200 },
        );
      }
      if (url.endsWith('/sync/workout-tracker') && init.method === 'DELETE') {
        return new Response(JSON.stringify({ appId: 'workout-tracker', deleted: true }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Unexpected' }), { status: 404 });
    };

    const session = await loginToCloud('https://sync.example.workers.dev/', 'alex', 'secret', mockFetch);
    assert.equal(session.apiUrl, 'https://sync.example.workers.dev');
    assert.equal(session.token, 'jwt-123');

    const pulled = await pullCloudChunks(session, 'workout-tracker', 100, mockFetch);
    assert.equal(pulled.chunks.length, 1);
    assert.equal(pulled.cursor, 500);

    const outgoing = Array.from({ length: 105 }, (_, i) => ({
      chunkId: `c-${i}`,
      payload: '{}',
      encrypted: false,
      deleted: false,
    }));
    const pushed = await pushCloudChunks(session, 'workout-tracker', outgoing, mockFetch);
    assert.equal(pushed.saved, 105);
    assert.equal(calls.filter(c => c.method === 'PUT').length, 2);
    assert.equal(calls.filter(c => c.method === 'PUT')[0].body.chunks.length, 100);
    assert.equal(calls.filter(c => c.method === 'PUT')[1].body.chunks.length, 5);

    await deleteCloudAppBackup(session, 'workout-tracker', mockFetch);
    assert.equal(calls.at(-1).method, 'DELETE');
  });

  it('merges TimestampedRecord maps using _updatedAt and tombstones', () => {
    const localMap = {
      a: { val: 'local-newer', _updatedAt: 200 },
      b: { val: 'remote-newer', _updatedAt: 100 },
      c: { val: 'local-only', _updatedAt: 150 },
      d: { val: 'same-ts', _updatedAt: 300 },
      e: { val: 'alive', _updatedAt: 100 },
    };
    const remoteMap = {
      a: { val: 'remote-older', _updatedAt: 100 },
      b: { val: 'remote-won', _updatedAt: 250 },
      d: { val: 'same-ts', _updatedAt: 300 },
      e: { _deleted: true, _updatedAt: 400 },
      f: { val: 'remote-only', _updatedAt: 180 },
    };

    const res = mergeRecordMap(localMap, remoteMap);
    assert.equal(res.changed, true);
    assert.deepEqual(res.localWins.sort(), ['a', 'c']);
    assert.equal(res.merged.a.val, 'local-newer');
    assert.equal(res.merged.b.val, 'remote-won');
    assert.equal(res.merged.c.val, 'local-only');
    assert.equal(res.merged.d.val, 'same-ts');
    assert.equal(res.merged.e._deleted, true);
    assert.equal(res.merged.f.val, 'remote-only');
  });

  it('formats time-aware greetings for display names and lowercase userIds', () => {
    assert.equal(formatGreeting(null), '');
    assert.equal(formatGreeting('  '), '');
    assert.equal(formatGreeting('alex', new Date(2026, 11, 4, 9, 0)), 'Good morning, Alex');
    assert.equal(formatGreeting('alex', new Date(2026, 11, 4, 14, 0)), 'Good afternoon, Alex');
    assert.equal(formatGreeting('alex', new Date(2026, 11, 4, 20, 0)), 'Good evening, Alex');
    assert.equal(formatGreeting('Maya K.', new Date(2026, 11, 4, 9, 0)), 'Good morning, Maya K.');
    assert.equal(formatGreeting('McDonald', new Date(2026, 11, 4, 14, 0)), 'Good afternoon, McDonald');
  });

  it('reconciles local owner transitions safely across users, logouts, 401 expiry, and anonymous mode', () => {
    // Cross-app user switch (User A -> User B): must wipe local data
    assert.deepEqual(
      reconcileLocalOwnerAction({
        sessionUserId: 'maya',
        localOwner: 'alex',
        metaInitialized: true,
        allowAnonymousMerge: false,
      }),
      { clearLocal: true, nextOwner: 'maya', forceFullPull: true },
    );

    // Same user re-login after 401 expiry: preserve offline edits
    assert.deepEqual(
      reconcileLocalOwnerAction({
        sessionUserId: 'alex',
        localOwner: 'alex',
        metaInitialized: true,
        allowAnonymousMerge: false,
      }),
      { clearLocal: false, nextOwner: 'alex', forceFullPull: false },
    );

    // Existing single-user upgrading to multi-user (already initialized)
    assert.deepEqual(
      reconcileLocalOwnerAction({
        sessionUserId: 'alex',
        localOwner: null,
        metaInitialized: true,
        allowAnonymousMerge: false,
      }),
      { clearLocal: false, nextOwner: 'alex', forceFullPull: false },
    );

    // First-time sign-in with unowned pre-login data: adopt and force full pull/merge
    assert.deepEqual(
      reconcileLocalOwnerAction({
        sessionUserId: 'maya',
        localOwner: null,
        metaInitialized: false,
        allowAnonymousMerge: false,
      }),
      { clearLocal: false, nextOwner: 'maya', forceFullPull: true },
    );

    // Optional-auth app (Little Learners) signing in from anonymous play: merge local progress
    assert.deepEqual(
      reconcileLocalOwnerAction({
        sessionUserId: 'maya',
        localOwner: null,
        metaInitialized: false,
        allowAnonymousMerge: true,
      }),
      { clearLocal: false, nextOwner: 'maya', forceFullPull: true },
    );

    // Signed out in another app on same origin: wipe stale local data
    assert.deepEqual(
      reconcileLocalOwnerAction({
        sessionUserId: null,
        localOwner: 'alex',
        metaInitialized: true,
        allowAnonymousMerge: true,
      }),
      { clearLocal: true, nextOwner: null, forceFullPull: false },
    );

    // Anonymous local play with no owner: keep intact
    assert.deepEqual(
      reconcileLocalOwnerAction({
        sessionUserId: null,
        localOwner: null,
        metaInitialized: false,
        allowAnonymousMerge: true,
      }),
      { clearLocal: false, nextOwner: null, forceFullPull: false },
    );
  });

  it('calls register, profile, change-password, logout-all, and admin endpoints cleanly', async () => {
    const calls = [];
    const mockFetch = async (url, init = {}) => {
      calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
      if (url.endsWith('/auth/register')) {
        return new Response(
          JSON.stringify({ token: 'jwt-new', userId: 'maya', displayName: 'Maya', role: 'user', expiresAt: 9999999999999 }),
          { status: 201 },
        );
      }
      if (url.endsWith('/auth/profile') && init.method === 'PATCH') {
        return new Response(JSON.stringify({ userId: 'maya', displayName: 'Maya K.', role: 'user' }), { status: 200 });
      }
      if (url.endsWith('/auth/change-password')) {
        return new Response(
          JSON.stringify({ token: 'jwt-v2', userId: 'maya', displayName: 'Maya K.', role: 'user', expiresAt: 9999999999999 }),
          { status: 200 },
        );
      }
      if (url.endsWith('/auth/logout-all')) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith('/admin/invites')) {
        return new Response(
          JSON.stringify({ code: 'ABCD-1234-EFGH-5678', codeHash: '0'.repeat(64), purpose: 'register', suggestedUserId: 'sam', displayName: 'Sam', role: 'user', createdBy: 'alex', createdAt: 1, expiresAt: 2 }),
          { status: 201 },
        );
      }
      if (url.endsWith('/admin/users')) {
        return new Response(JSON.stringify({ users: [], invites: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    };

    const sess = await registerWithInvite(
      'https://sync.example.com',
      { inviteCode: 'ABCD-EFGH', userId: 'maya', displayName: 'Maya', password: 'password-123' },
      mockFetch,
    );
    assert.equal(sess.displayName, 'Maya');
    assert.equal(sess.role, 'user');

    const profile = await updateCloudProfile(sess, { displayName: 'Maya K.' }, mockFetch);
    assert.equal(profile.displayName, 'Maya K.');

    const rotated = await changeCloudPassword(sess, 'password-123', 'password-456', mockFetch);
    assert.equal(rotated.token, 'jwt-v2');

    await logoutAllCloudSessions(rotated, mockFetch);
    await createAdminInvite(rotated, { suggestedUserId: 'sam', displayName: 'Sam' }, mockFetch);
    const dir = await listAdminUsers(rotated, mockFetch);
    assert.deepEqual(dir, { users: [], invites: [] });
    assert.equal(calls.length, 6);
  });

  it('sets keepalive on small batched pushes and omits it above 60 KB', async () => {
    const keepalives = [];
    const mockFetch = async (_url, init = {}) => {
      keepalives.push(Boolean(init.keepalive));
      return new Response(
        JSON.stringify({ appId: 'daily-planner', serverTime: 100, saved: 1 }),
        { status: 200 },
      );
    };
    const session = {
      apiUrl: 'https://sync.example.com',
      token: 'jwt',
      userId: 'alex',
      expiresAt: 9999999999999,
    };

    await pushCloudChunks(
      session,
      'daily-planner',
      [{ chunkId: 'settings', payload: '{"ok":true}' }],
      mockFetch,
      { keepalive: true },
    );
    await pushCloudChunks(
      session,
      'daily-planner',
      [{ chunkId: 'tasks-2026-12', payload: 'x'.repeat(65_000) }],
      mockFetch,
      { keepalive: true },
    );

    assert.deepEqual(keepalives, [true, false]);
  });

  it('advances pull cursor only from pulled chunks (never push/pull serverTime) and resets on fullPull', () => {
    // Incremental no-op pull: cursor stays at previousCursor
    assert.equal(
      computeNextSyncCursor({ previousCursor: 1000, pulledCursor: 1000, fullPull: false }),
      1000,
    );
    // Incremental pull with newer chunk: advances to pulledCursor
    assert.equal(
      computeNextSyncCursor({ previousCursor: 1000, pulledCursor: 1500, fullPull: false }),
      1500,
    );
    // Full pull resets to server max updatedAt (even if previousCursor was stale/higher)
    assert.equal(
      computeNextSyncCursor({ previousCursor: 5000, pulledCursor: 2000, fullPull: true }),
      2000,
    );
    assert.equal(
      computeNextSyncCursor({ previousCursor: 5000, pulledCursor: 0, fullPull: true }),
      0,
    );
  });

  it('filters fullPull exports so unchanged pulled chunks are not re-uploaded', () => {
    const exported = [
      { chunkId: 'tasks-2026-11', data: { localOnly: true } },
      { chunkId: 'tasks-2026-12', data: { localWin: true } },
      { chunkId: 'settings', data: { unchanged: true } },
    ];
    const filtered = filterChunksToPush({
      exported,
      fullPull: true,
      pulledChunkIds: new Set(['tasks-2026-12', 'settings']),
      mustPushChunkIds: new Set(['tasks-2026-12']),
    });
    assert.deepEqual(
      filtered.map(c => c.chunkId),
      ['tasks-2026-11', 'tasks-2026-12'],
    );

    // Fresh empty device signing in: all exported chunks exist remotely and none have local wins
    assert.deepEqual(
      filterChunksToPush({
        exported: [{ chunkId: 'settings', data: {} }],
        fullPull: true,
        pulledChunkIds: new Set(['settings']),
        mustPushChunkIds: new Set(),
      }),
      [],
    );
  });

  it('preserves dirtyChunks edited while a sync export/push is in flight', () => {
    const remaining = computeRemainingDirtyChunks({
      latestDirtyChunks: ['tasks-2026-12', 'days-2026-12', 'plans'],
      attemptedChunkIds: new Set(['tasks-2026-12', 'days-2026-12']),
      pushedChunkIds: new Set(['tasks-2026-12', 'days-2026-12']),
      dirtySeqByChunk: new Map([
        ['tasks-2026-12', 4], // edited again AFTER exportStartSeq=2
        ['days-2026-12', 2], // edited at/before exportStartSeq=2 -> cleared
        ['plans', 3], // newly dirtied during push -> kept
      ]),
      exportStartSeq: 2,
    });
    assert.deepEqual(remaining, ['tasks-2026-12', 'plans']);
  });
});
