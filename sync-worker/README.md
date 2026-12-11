# pwa-sync-worker

Lightweight Cloudflare Worker + D1 SQLite multi-user sync API for the 5 standalone Angular PWAs (`daily-planner`, `english-fluency`, `kid-learning-games`, `money-manager`, `workout-tracker`).

## Features
- **Multi-user D1 identity (`users` + `invites`)**: Invite-only account creation, admin user management, display names, one-time password reset codes, and zero-knowledge PBKDF2 authentication proofs.
- **Immediate JWT revocation**: Token-versioned HS256 JWTs (`tv` claim) invalidated instantly on password change, `logout-all`, role change, or account disable.
- **Per-user sync isolation**: Every chunk is partitioned by `(user_id, app_id, chunk_id)` in D1.

## First-Time Cloudflare Setup

Run these commands from `sync-worker/` (if your network uses a corporate/local proxy CA, set `$env:NODE_OPTIONS='--use-system-ca'` first):

1. **Authenticate Wrangler with Cloudflare** (opens browser):
   ```powershell
   npx.cmd wrangler login
   ```
2. **Create the D1 database:**
   ```powershell
   npx.cmd wrangler d1 create pwa-sync-db
   ```
   Copy the printed `database_id` UUID into `wrangler.jsonc`.
3. **Apply the D1 schema migrations remotely:**
   ```powershell
   npm.cmd run db:migrate:remote
   ```
4. **Set the JWT secret:**
   ```powershell
   npm.cmd run hash-user -- --jwt-secret
   npx.cmd wrangler secret put JWT_SECRET
   ```
5. **Seed your initial admin account in D1** (password never leaves your machine):
   ```powershell
   npm.cmd run manage-users -- --user yourid --name "Your Name" --role admin
   ```
   Run the printed `wrangler d1 execute` command.
   *(Upgrading from `AUTH_USERS_JSON`? Simply apply migration `0002` and deploy — your existing user automatically promotes into the D1 `users` table as `admin` on your next login or active session request.)*
6. **Deploy the Worker:**
   ```powershell
   npm.cmd run deploy
   ```
7. **Verify the live endpoint:**
   ```powershell
   Invoke-RestMethod https://sync.rajeswarandhandapani.com/health
   ```

## Local Development & Tests

```powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd run db:migrate:local
```
