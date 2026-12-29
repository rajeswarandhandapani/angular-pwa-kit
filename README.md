# angular-pwa-kit

Shared base library, Tailwind CSS v4 + DaisyUI v5 theme layer, Path A GitHub Actions deployment workflow, and sync CLI for standalone zero-backend Angular PWAs.

## How it works

Each Angular PWA lives in its own standalone repository and configures [`angular-pwa-kit.json`](../english-fluency/angular-pwa-kit.json). Instead of publishing and token-authenticating private npm packages, `sync-ng-kit` copies the selected TypeScript/CSS modules cleanly into `src/app/kit/` and tracks SHA-256 checksums (`--check` fails CI/checks if vendored kit files drift).

Because every app compiles its vendored `src/app/kit/` files with its own Angular CLI + Tailwind PostCSS build, there is zero Angular peer-dependency lockstep overhead across repos.

## Included modules (`kit/`)

| File | Purpose |
| --- | --- |
| `theme.css` | Tailwind v4 + DaisyUI v5 light and dark themes, type scale, page widths, navigation layout, calendar cells, SVG chart classes, toast & timer bar styles. Apps set `--app-accent` and `--app-accent-dark` (both are fills that carry white text) and may widen `--page-max`. From 1024px with a mouse, buttons keep the size of their `btn-xs`/`btn-sm` class; everywhere else every button is at least 44px tall |
| `fonts.css` + `fonts/` | Optional bundled Anek Latin and Anek Tamil (SIL Open Font License). The theme uses the device font, so an app that wants these also sets `--font-sans`. Needs `font-src 'self'` in the CSP and `/media/*.woff2` in `ngsw-config.json` |
| `theme.service.ts` | Signal-based `ThemeService` (match device, light, dark; retired theme names map to light or dark) |
| `app-shell.component.ts` | `<kit-app-shell>`: a top bar that slides away on scroll below 1024px, with a drop-down menu button on phones and links from 640px, with `KIT_ICONS` per nav item; `<kit-timer-bar>`, `<kit-toast>`, `<kit-confirm-dialog>` |
| `timer.service.ts` + `timer-bar.component.ts` | Countdown timer with Wake Lock, WebAudio chime, visibility sync, and floating controls |
| `toast.service.ts` + `toast.component.ts` | Signal toast notifications with optional undo/action button |
| `confirm-dialog.service.ts` + `confirm-dialog.component.ts` | Promise-based `<dialog>` confirmation modal |
| `idb.ts` | Typed IndexedDB wrapper factory (`createDb`, `requestPersist`) |
| `dates.ts` | DST-safe noon-anchored ISO date helpers and `Intl.DateTimeFormat` builders |
| `ics.ts` | Recurring `.ics` calendar generator and `reminderDue` evaluator |
| `chart-kit.ts` | Responsive SVG chart helpers (`barPath`, `niceScale`, `pointerIn`) |
| `storage-utils.ts` | Blob file `downloadFile` and `copyText` clipboard helper |
| `crypto.ts` | Client-side PBKDF2 auth proof derivation and AES-GCM-256 JSON encryption helpers |
| `cloud-sync.ts` | Pure HTTP sync client (`loginToCloud`, `pullCloudChunks`, `pushCloudChunks`, `mergeRecordMap`) |
| `cloud-sync.service.ts` | Signal-based `CloudSyncService` for auth session, debounced delta sync, and E2EE unlock state |
| `cloud-sync-card.component.ts` | Drop-in DaisyUI `<kit-cloud-sync-card>` login, unlock, and sync controls |

## Cloud Sync Backend (`sync-worker/`)

Contains the shared Cloudflare Worker + D1 SQLite sync API (`pwa-sync-worker`) used by `kit/cloud-sync.service.ts`. See [`sync-worker/README.md`](./sync-worker/README.md) for deployment and secret setup.

## Commands

```powershell
# Run kit unit tests (pure TS executed directly via Node 24)
npm.cmd test

# Check vendored apps for drift
.\bin\sync-ng-kit.cmd --check

# Sync updated kit modules into an app
.\bin\sync-ng-kit.cmd --app english-fluency

# Wire kit + Tailwind PostCSS + Path A workflow into an Angular app
.\bin\new-ng-pwa.cmd my-app --name "My App" --port 4177
```
