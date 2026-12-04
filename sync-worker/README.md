# pwa-sync-worker

Lightweight Cloudflare Worker + D1 SQLite sync API for the 5 standalone Angular PWAs (`daily-planner`, `english-fluency`, `kid-learning-games`, `money-manager`, `workout-tracker`).

## First-Time Cloudflare Setup

Run these commands from `c:\prorajes\repos\angular-pwa-kit\sync-worker` (if your network uses a corporate/local proxy CA, set `$env:NODE_OPTIONS='--use-system-ca'` first):

1. **Authenticate Wrangler with Cloudflare** (opens browser):
   ```powershell
   npx.cmd wrangler login
   ```
2. **Create the D1 database:**
   ```powershell
   npx.cmd wrangler d1 create pwa-sync-db
   ```
   Copy the printed `database_id` UUID into `wrangler.jsonc`.
3. **Apply the D1 schema migration remotely:**
   ```powershell
   npm.cmd run db:migrate:remote
   ```
4. **Generate your fixed `userid` + password hash & JWT secret locally** (password never leaves your machine):
   ```powershell
   npm.cmd run hash-user
   ```
5. **Upload both secrets to Cloudflare:**
   ```powershell
   npx.cmd wrangler secret put AUTH_USERS_JSON
   npx.cmd wrangler secret put JWT_SECRET
   ```
6. **Deploy the Worker:**
   ```powershell
   npm.cmd run deploy
   ```
7. **Verify the live endpoint:**
   ```powershell
   Invoke-RestMethod https://pwa-sync-worker.<your-subdomain>.workers.dev/health
   ```

## Local Development & Tests

```powershell
npm.cmd run typecheck
npm.cmd test
npm.cmd run db:migrate:local
```
