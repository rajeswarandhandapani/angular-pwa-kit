// Drop-in DaisyUI Sign-in & Account card powered by CloudSyncService.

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
        @if (!sync.signedIn()) {
          <h2 class="text-base font-bold m-0">Sign in</h2>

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
                <span class="text-xs opacity-75">Passphrase</span>
                <input
                  type="password"
                  class="input input-bordered w-full min-h-11"
                  autocomplete="off"
                  placeholder="Enter your encryption passphrase"
                  [value]="passphraseInput()"
                  (input)="passphraseInput.set(readInput($event))"
                />
              </label>
            }

            @if (sync.lastError(); as err) {
              <p class="text-xs text-error m-0" role="alert">{{ err }}</p>
            }

            <div class="pt-1">
              <button type="submit" class="btn btn-primary min-h-11" [disabled]="busy()">
                {{ busy() ? 'Signing in…' : 'Sign in' }}
              </button>
            </div>
          </form>
        } @else if (sync.status() === 'locked') {
          <h2 class="text-base font-bold m-0">Unlock</h2>
          <p class="text-sm m-0">
            Signed in as <strong>{{ sync.userId() }}</strong>. Enter your passphrase to continue.
          </p>

          <form class="flex flex-col gap-2.5" (submit)="onUnlock($event)">
            <label class="flex flex-col gap-1">
              <span class="text-xs opacity-75">Passphrase</span>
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
                {{ busy() ? 'Unlocking…' : 'Unlock' }}
              </button>
              <button type="button" class="btn btn-outline min-h-11" [disabled]="busy()" (click)="onSignOut()">
                Sign out
              </button>
            </div>
          </form>
        } @else {
          <div class="flex items-center justify-between gap-2">
            <h2 class="text-base font-bold m-0">Account</h2>
            @if (sync.status() === 'offline') {
              <span class="badge badge-sm badge-warning">Offline</span>
            } @else if (sync.status() === 'error') {
              <span class="badge badge-sm badge-error">Error</span>
            }
          </div>

          <div class="flex flex-col gap-1 text-sm">
            <p class="m-0">
              Signed in as <strong>{{ sync.userId() }}</strong>
            </p>
            @if (formattedLastSync(); as ts) {
              <p class="text-xs opacity-75 m-0">Last updated: {{ ts }}</p>
            }
          </div>

          @if (sync.lastError(); as err) {
            <p class="text-xs text-error m-0" role="alert">{{ err }}</p>
          }

          <div class="flex flex-wrap gap-2">
            <button
              type="button"
              class="btn btn-primary btn-sm min-h-10"
              [disabled]="busy() || sync.status() === 'syncing'"
              (click)="onRefresh()"
            >
              {{ sync.status() === 'syncing' ? 'Refreshing…' : 'Refresh' }}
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
              Delete cloud data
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
        encryptionPassphrase: this.passphraseInput() || undefined,
      });
      if (ok) {
        this.passwordInput.set('');
        this.passphraseInput.set('');
        this.toast.show('Signed in.');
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
        this.toast.show('Unlocked.');
      }
    } finally {
      this.busy.set(false);
    }
  }

  async onRefresh(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      const ok = await this.sync.syncNow({ full: false });
      if (ok) this.toast.show('Up to date.');
    } finally {
      this.busy.set(false);
    }
  }

  async onSignOut(): Promise<void> {
    if (this.busy()) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine && this.sync.hasUnsyncedChanges()) {
      const ok = await this.confirmDlg.confirm(
        'Sign out while offline?',
        'You have unsaved offline changes. Signing out will clear local data on this device.',
        'Sign out',
      );
      if (!ok) return;
    }
    this.busy.set(true);
    try {
      await this.sync.signOut({ eraseLocal: true });
      this.passwordInput.set('');
      this.passphraseInput.set('');
      this.toast.show('Signed out.');
    } finally {
      this.busy.set(false);
    }
  }

  async onDeleteCloudCopy(): Promise<void> {
    const ok = await this.confirmDlg.confirm(
      'Delete saved cloud data for this app?',
      'Local data on this device will stay intact, but your saved cloud copy for this app will be permanently deleted.',
      'Delete cloud data',
    );
    if (!ok) return;
    this.busy.set(true);
    try {
      const deleted = await this.sync.deleteCloudBackup();
      if (deleted) this.toast.show('Cloud data deleted.');
    } finally {
      this.busy.set(false);
    }
  }
}
