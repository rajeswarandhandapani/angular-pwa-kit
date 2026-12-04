// Drop-in DaisyUI Cloud Sync card powered by CloudSyncService.

import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { CloudSyncService } from './cloud-sync.service';
import { ConfirmDialogService } from './confirm-dialog.service';
import { ToastService } from './toast.service';

@Component({
  selector: 'kit-cloud-sync-card',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card bg-base-100 border border-base-300 shadow-xs">
      <div class="card-body p-4 gap-3">
        <div class="flex items-center justify-between gap-2">
          <h2 class="text-base font-bold m-0">Cloud Sync</h2>
          @if (sync.signedIn()) {
            <span class="badge badge-sm" [class]="statusBadgeClass()">{{ statusLabel() }}</span>
          }
        </div>

        @if (!sync.signedIn()) {
          <p class="text-xs opacity-75 m-0">
            Sign in once with your fixed sync account to back up this app and sync across devices.
          </p>

          <form class="flex flex-col gap-2.5" (submit)="onSignIn($event)">
            <label class="flex flex-col gap-1">
              <span class="text-xs opacity-75">User ID</span>
              <input
                id="cloud-sync-userid"
                type="text"
                class="input input-bordered w-full min-h-11"
                autocomplete="username"
                autocapitalize="none"
                placeholder="Enter your user ID"
                [value]="userIdInput()"
                (input)="userIdInput.set(readInput($event))"
              />
            </label>

            <label class="flex flex-col gap-1">
              <span class="text-xs opacity-75">Password</span>
              <input
                type="password"
                class="input input-bordered w-full min-h-11"
                autocomplete="current-password"
                [value]="passwordInput()"
                (input)="passwordInput.set(readInput($event))"
              />
            </label>

            @if (sync.requireEncryption()) {
              <label class="flex flex-col gap-1">
                <span class="text-xs opacity-75">Encryption passphrase</span>
                <input
                  type="password"
                  class="input input-bordered w-full min-h-11"
                  autocomplete="off"
                  placeholder="Encrypts data in browser before upload"
                  [value]="passphraseInput()"
                  (input)="passphraseInput.set(readInput($event))"
                />
              </label>
            }

            <details class="text-xs">
              <summary class="cursor-pointer opacity-75 select-none py-1">Sync server URL</summary>
              <label class="flex flex-col gap-1 mt-1.5">
                <input
                  type="url"
                  class="input input-bordered input-sm w-full"
                  [value]="apiUrlInput()"
                  (input)="apiUrlInput.set(readInput($event))"
                />
              </label>
            </details>

            @if (sync.lastError(); as err) {
              <p class="text-xs text-error m-0" role="alert">{{ err }}</p>
            }

            <div class="pt-1">
              <button type="submit" class="btn btn-primary min-h-11" [disabled]="busy()">
                {{ busy() ? 'Signing in…' : 'Sign in & Sync' }}
              </button>
            </div>
          </form>
        } @else if (sync.status() === 'locked') {
          <p class="text-sm m-0">
            Signed in as <strong>{{ sync.userId() }}</strong>. Enter your encryption passphrase to unlock sync on this device.
          </p>

          <form class="flex flex-col gap-2.5" (submit)="onUnlock($event)">
            <label class="flex flex-col gap-1">
              <span class="text-xs opacity-75">Encryption passphrase</span>
              <input
                type="password"
                class="input input-bordered w-full min-h-11"
                autocomplete="off"
                [value]="passphraseInput()"
                (input)="passphraseInput.set(readInput($event))"
              />
            </label>

            @if (sync.lastError(); as err) {
              <p class="text-xs text-error m-0" role="alert">{{ err }}</p>
            }

            <div class="flex flex-wrap gap-2">
              <button type="submit" class="btn btn-primary min-h-11" [disabled]="busy()">
                {{ busy() ? 'Unlocking…' : 'Unlock & Sync' }}
              </button>
              <button type="button" class="btn btn-outline min-h-11" [disabled]="busy()" (click)="onSignOut()">
                Sign out
              </button>
            </div>
          </form>
        } @else {
          <div class="flex flex-col gap-1 text-sm">
            <p class="m-0">
              Signed in as <strong>{{ sync.userId() }}</strong>
            </p>
            <p class="text-xs opacity-75 m-0">
              @if (formattedLastSync(); as ts) {
                Last synced: {{ ts }}
              } @else {
                Not synced yet.
              }
            </p>
          </div>

          @if (sync.lastError(); as err) {
            <p class="text-xs text-error m-0" role="alert">{{ err }}</p>
          }

          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              class="btn btn-primary btn-sm min-h-10"
              [disabled]="busy() || sync.status() === 'syncing'"
              (click)="onSyncNow(false)"
            >
              {{ sync.status() === 'syncing' ? 'Syncing…' : 'Sync now' }}
            </button>
            <button
              type="button"
              class="btn btn-outline btn-sm min-h-10"
              [disabled]="busy() || sync.status() === 'syncing'"
              (click)="onSyncNow(true)"
            >
              Full resync
            </button>
            <button
              type="button"
              class="btn btn-outline btn-sm min-h-10"
              [disabled]="busy()"
              (click)="onSignOut()"
            >
              Sign out
            </button>
            <button
              type="button"
              class="btn btn-outline btn-error btn-sm min-h-10"
              [disabled]="busy()"
              (click)="onDeleteCloudCopy()"
            >
              Delete cloud copy
            </button>
          </div>
        }
      </div>
    </section>
  `,
})
export class CloudSyncCardComponent {
  readonly sync = inject(CloudSyncService);
  private readonly confirmDlg = inject(ConfirmDialogService);
  private readonly toast = inject(ToastService);

  readonly busy = signal(false);
  readonly userIdInput = signal('');
  readonly passwordInput = signal('');
  readonly passphraseInput = signal('');
  readonly apiUrlInput = signal(this.sync.apiUrl());

  readonly statusLabel = computed(() => {
    switch (this.sync.status()) {
      case 'syncing':
        return 'Syncing';
      case 'synced':
        return 'Synced';
      case 'offline':
        return 'Offline';
      case 'error':
        return 'Error';
      case 'locked':
        return 'Locked';
      default:
        return 'Ready';
    }
  });

  readonly statusBadgeClass = computed(() => {
    switch (this.sync.status()) {
      case 'syncing':
        return 'badge-info';
      case 'synced':
        return 'badge-success';
      case 'offline':
        return 'badge-warning';
      case 'error':
      case 'locked':
        return 'badge-error';
      default:
        return 'badge-ghost';
    }
  });

  readonly formattedLastSync = computed(() => {
    const iso = this.sync.lastSyncedAt();
    if (!iso) return null;
    try {
      return new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date(iso));
    } catch {
      return iso;
    }
  });

  readInput(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  async onSignIn(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy()) return;
    const uid = this.userIdInput().trim();
    const pw = this.passwordInput();
    if (!uid || !pw) {
      this.sync.lastError.set('Enter both User ID and Password.');
      return;
    }
    this.busy.set(true);
    try {
      const ok = await this.sync.signIn(uid, pw, {
        apiUrl: this.apiUrlInput().trim() || undefined,
        encryptionPassphrase: this.passphraseInput() || undefined,
      });
      if (ok) {
        this.passwordInput.set('');
        this.passphraseInput.set('');
        this.toast.show('Cloud sync connected.');
      }
    } finally {
      this.busy.set(false);
    }
  }

  async onUnlock(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy()) return;
    this.busy.set(true);
    try {
      const ok = await this.sync.unlockEncryption(this.passphraseInput());
      if (ok) {
        this.passphraseInput.set('');
        this.toast.show('Cloud sync unlocked.');
      }
    } finally {
      this.busy.set(false);
    }
  }

  async onSyncNow(full: boolean): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      const ok = await this.sync.syncNow({ full });
      if (ok) this.toast.show(full ? 'Full cloud resync complete.' : 'Synced with cloud.');
    } finally {
      this.busy.set(false);
    }
  }

  async onSignOut(): Promise<void> {
    if (this.busy()) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine && this.sync.hasUnsyncedChanges()) {
      const ok = await this.confirmDlg.confirm(
        'Sign out while offline?',
        'You have unsynced changes. Signing out will erase local data on this device.',
        'Sign out',
      );
      if (!ok) return;
    }
    this.busy.set(true);
    try {
      await this.sync.signOut({ eraseLocal: true });
      this.passwordInput.set('');
      this.passphraseInput.set('');
      this.toast.show('Signed out and cleared local copy.');
    } finally {
      this.busy.set(false);
    }
  }

  async onDeleteCloudCopy(): Promise<void> {
    const ok = await this.confirmDlg.confirm(
      'Delete cloud copy for this app?',
      'Data saved on this device will stay intact, but the cloud backup for this app will be permanently deleted.',
      'Delete cloud copy',
    );
    if (!ok) return;
    this.busy.set(true);
    try {
      const deleted = await this.sync.deleteCloudBackup();
      if (deleted) this.toast.show('Cloud backup deleted.');
    } finally {
      this.busy.set(false);
    }
  }
}
