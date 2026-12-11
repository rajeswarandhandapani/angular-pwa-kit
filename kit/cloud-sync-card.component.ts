// Drop-in DaisyUI Sign-in, Invite Registration, Password Reset, Profile, and Admin Management card powered by CloudSyncService.

import { ChangeDetectionStrategy, Component, computed, effect, inject, signal } from '@angular/core';
import type {
  AdminInviteRecord,
  AdminUserRecord,
  CloudUserRole,
  CreatedInviteResponse,
} from './cloud-sync';
import { CloudSyncService } from './cloud-sync.service';
import { ConfirmDialogService } from './confirm-dialog.service';
import { copyText } from './storage-utils';
import { ToastService } from './toast.service';

type AuthCardMode = 'signin' | 'invite' | 'reset';

function readUrlParam(name: string): string {
  if (typeof window === 'undefined') return '';
  try {
    const fromSearch = new URLSearchParams(window.location.search).get(name);
    if (fromSearch) return fromSearch.trim();
    const hash = window.location.hash || '';
    const qIdx = hash.indexOf('?');
    if (qIdx >= 0) {
      const fromHash = new URLSearchParams(hash.slice(qIdx + 1)).get(name);
      if (fromHash) return fromHash.trim();
    }
  } catch { }
  return '';
}

@Component({
  selector: 'kit-cloud-sync-card',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="card bg-base-100 border border-base-300 shadow-xs">
      <div class="card-body p-4 gap-3">
        @if (!sync.signedIn()) {
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <h2 class="text-base font-bold m-0">
              @if (authMode() === 'invite') {
                Create account
              } @else if (authMode() === 'reset') {
                Reset password
              } @else {
                Sign in
              }
            </h2>
            <div class="flex gap-1" role="tablist" aria-label="Authentication mode">
              <button
                type="button"
                role="tab"
                class="btn btn-xs"
                [class.btn-primary]="authMode() === 'signin'"
                [class.btn-ghost]="authMode() !== 'signin'"
                [attr.aria-selected]="authMode() === 'signin'"
                (click)="setAuthMode('signin')"
              >
                Sign in
              </button>
              <button
                type="button"
                role="tab"
                class="btn btn-xs"
                [class.btn-primary]="authMode() === 'invite'"
                [class.btn-ghost]="authMode() !== 'invite'"
                [attr.aria-selected]="authMode() === 'invite'"
                (click)="setAuthMode('invite')"
              >
                Use invite
              </button>
              <button
                type="button"
                role="tab"
                class="btn btn-xs"
                [class.btn-primary]="authMode() === 'reset'"
                [class.btn-ghost]="authMode() !== 'reset'"
                [attr.aria-selected]="authMode() === 'reset'"
                (click)="setAuthMode('reset')"
              >
                Reset
              </button>
            </div>
          </div>

          @if (authMode() === 'signin') {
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
          } @else if (authMode() === 'invite') {
            <form class="flex flex-col gap-2.5" (submit)="onRegister($event)">
              <label class="flex flex-col gap-1">
                <span class="text-xs opacity-75">Invite code</span>
                <input
                  type="text"
                  class="input input-bordered w-full min-h-11 font-mono"
                  autocomplete="off"
                  autocapitalize="characters"
                  placeholder="XXXX-XXXX-XXXX-XXXX"
                  [value]="inviteCodeInput()"
                  (input)="inviteCodeInput.set(readInput($event))"
                />
              </label>

              <label class="flex flex-col gap-1">
                <span class="text-xs opacity-75">User ID</span>
                <input
                  id="cloud-sync-userid"
                  type="text"
                  class="input input-bordered w-full min-h-11"
                  autocomplete="username"
                  autocapitalize="none"
                  placeholder="Choose a lowercase user ID"
                  [value]="userIdInput()"
                  (input)="userIdInput.set(readInput($event))"
                />
              </label>

              <label class="flex flex-col gap-1">
                <span class="text-xs opacity-75">Display name</span>
                <input
                  type="text"
                  class="input input-bordered w-full min-h-11"
                  autocomplete="name"
                  placeholder="Shown in your greeting"
                  [value]="displayNameInput()"
                  (input)="displayNameInput.set(readInput($event))"
                />
              </label>

              <label class="flex flex-col gap-1">
                <span class="text-xs opacity-75">Password</span>
                <input
                  type="password"
                  class="input input-bordered w-full min-h-11"
                  autocomplete="new-password"
                  placeholder="At least 8 characters"
                  [value]="passwordInput()"
                  (input)="passwordInput.set(readInput($event))"
                />
              </label>

              <label class="flex flex-col gap-1">
                <span class="text-xs opacity-75">Confirm password</span>
                <input
                  type="password"
                  class="input input-bordered w-full min-h-11"
                  autocomplete="new-password"
                  [value]="confirmPasswordInput()"
                  (input)="confirmPasswordInput.set(readInput($event))"
                />
              </label>

              @if (sync.requireEncryption()) {
                <label class="flex flex-col gap-1">
                  <span class="text-xs opacity-75">Encryption passphrase</span>
                  <input
                    type="password"
                    class="input input-bordered w-full min-h-11"
                    autocomplete="off"
                    placeholder="Private key kept only on your devices"
                    [value]="passphraseInput()"
                    (input)="passphraseInput.set(readInput($event))"
                  />
                  <span class="text-xs opacity-65">
                    Used to encrypt your financial data before upload. The server never sees it.
                  </span>
                </label>
              }

              @if (sync.lastError(); as err) {
                <p class="text-xs text-error m-0" role="alert">{{ err }}</p>
              }

              <div class="pt-1">
                <button type="submit" class="btn btn-primary min-h-11" [disabled]="busy()">
                  {{ busy() ? 'Creating account…' : 'Create account' }}
                </button>
              </div>
            </form>
          } @else {
            <form class="flex flex-col gap-2.5" (submit)="onResetPassword($event)">
              <label class="flex flex-col gap-1">
                <span class="text-xs opacity-75">Reset code</span>
                <input
                  type="text"
                  class="input input-bordered w-full min-h-11 font-mono"
                  autocomplete="off"
                  autocapitalize="characters"
                  placeholder="XXXX-XXXX-XXXX-XXXX"
                  [value]="inviteCodeInput()"
                  (input)="inviteCodeInput.set(readInput($event))"
                />
              </label>

              <label class="flex flex-col gap-1">
                <span class="text-xs opacity-75">User ID</span>
                <input
                  id="cloud-sync-userid"
                  type="text"
                  class="input input-bordered w-full min-h-11"
                  autocomplete="username"
                  autocapitalize="none"
                  placeholder="Your user ID"
                  [value]="userIdInput()"
                  (input)="userIdInput.set(readInput($event))"
                />
              </label>

              <label class="flex flex-col gap-1">
                <span class="text-xs opacity-75">New password</span>
                <input
                  type="password"
                  class="input input-bordered w-full min-h-11"
                  autocomplete="new-password"
                  placeholder="At least 8 characters"
                  [value]="passwordInput()"
                  (input)="passwordInput.set(readInput($event))"
                />
              </label>

              <label class="flex flex-col gap-1">
                <span class="text-xs opacity-75">Confirm new password</span>
                <input
                  type="password"
                  class="input input-bordered w-full min-h-11"
                  autocomplete="new-password"
                  [value]="confirmPasswordInput()"
                  (input)="confirmPasswordInput.set(readInput($event))"
                />
              </label>

              @if (sync.requireEncryption()) {
                <label class="flex flex-col gap-1">
                  <span class="text-xs opacity-75">Encryption passphrase</span>
                  <input
                    type="password"
                    class="input input-bordered w-full min-h-11"
                    autocomplete="off"
                    placeholder="Enter your existing encryption passphrase"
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
                  {{ busy() ? 'Resetting…' : 'Reset password' }}
                </button>
              </div>
            </form>
          }
        } @else if (sync.status() === 'locked') {
          <h2 class="text-base font-bold m-0">Unlock</h2>
          <p class="text-sm m-0">
            Signed in as <strong>{{ sync.displayName() }}</strong>
            <span class="opacity-65">(&#64;{{ sync.userId() }})</span>. Enter your passphrase to continue.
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
            <div class="flex items-center gap-2">
              <h2 class="text-base font-bold m-0">Account</h2>
              @if (sync.isAdmin()) {
                <span class="badge badge-xs badge-primary">Admin</span>
              }
            </div>
            @if (sync.status() === 'offline') {
              <span class="badge badge-sm badge-warning">Offline</span>
            } @else if (sync.status() === 'error') {
              <span class="badge badge-sm badge-error">Error</span>
            }
          </div>

          <div class="flex flex-col gap-0.5 text-sm">
            <p class="m-0">
              Signed in as <strong>{{ sync.displayName() }}</strong>
              <span class="text-xs opacity-65"> (&#64;{{ sync.userId() }})</span>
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

          <details class="border-t border-base-300 pt-2">
            <summary class="text-xs font-semibold cursor-pointer select-none opacity-80">
              Profile &amp; security
            </summary>

            <div class="flex flex-col gap-3 pt-3">
              <form class="flex flex-col gap-2" (submit)="onSaveProfile($event)">
                <label class="flex flex-col gap-1">
                  <span class="text-xs opacity-75">Display name</span>
                  <div class="flex gap-2">
                    <input
                      type="text"
                      class="input input-bordered input-sm flex-1 min-h-10"
                      [value]="profileNameInput()"
                      (input)="profileNameInput.set(readInput($event))"
                    />
                    <button type="submit" class="btn btn-outline btn-sm min-h-10" [disabled]="busy()">
                      Save name
                    </button>
                  </div>
                </label>
              </form>

              <form class="flex flex-col gap-2 border-t border-base-200 pt-2" (submit)="onChangePassword($event)">
                <span class="text-xs font-semibold opacity-80">Change password</span>
                @if (sync.requireEncryption()) {
                  <p class="text-xs opacity-65 m-0">
                    Changes your sign-in password and signs out other devices. Your separate encryption passphrase is not changed.
                  </p>
                }
                <input
                  type="password"
                  class="input input-bordered input-sm min-h-10"
                  autocomplete="current-password"
                  placeholder="Current password"
                  [value]="currentPwInput()"
                  (input)="currentPwInput.set(readInput($event))"
                />
                <input
                  type="password"
                  class="input input-bordered input-sm min-h-10"
                  autocomplete="new-password"
                  placeholder="New password (min 8 chars)"
                  [value]="newPwInput()"
                  (input)="newPwInput.set(readInput($event))"
                />
                <input
                  type="password"
                  class="input input-bordered input-sm min-h-10"
                  autocomplete="new-password"
                  placeholder="Confirm new password"
                  [value]="confirmNewPwInput()"
                  (input)="confirmNewPwInput.set(readInput($event))"
                />
                <div class="flex flex-wrap gap-2">
                  <button type="submit" class="btn btn-outline btn-sm min-h-10" [disabled]="busy()">
                    Update password
                  </button>
                  <button
                    type="button"
                    class="btn btn-ghost btn-sm min-h-10 text-error"
                    [disabled]="busy()"
                    (click)="onSignOutAll()"
                  >
                    Sign out all devices
                  </button>
                </div>
              </form>
            </div>
          </details>

          @if (sync.isAdmin()) {
            <details class="border-t border-base-300 pt-2" (toggle)="onAdminToggle($event)">
              <summary class="text-xs font-semibold cursor-pointer select-none opacity-80">
                Manage users (Admin)
              </summary>

              <div class="flex flex-col gap-3 pt-3">
                <form class="flex flex-col gap-2 bg-base-200/50 rounded-lg p-3" (submit)="onCreateInvite($event)">
                  <span class="text-xs font-semibold">Create invite or reset code</span>
                  <div class="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <select
                      class="select select-bordered select-sm min-h-9"
                      [value]="invitePurpose()"
                      (change)="invitePurpose.set($any($event.target).value)"
                    >
                      <option value="register">New user invite</option>
                      <option value="reset">Password reset code</option>
                    </select>
                    @if (invitePurpose() === 'register') {
                      <select
                        class="select select-bordered select-sm min-h-9"
                        [value]="inviteRole()"
                        (change)="inviteRole.set($any($event.target).value)"
                      >
                        <option value="user">Role: User</option>
                        <option value="admin">Role: Admin</option>
                      </select>
                    }
                    <input
                      type="text"
                      class="input input-bordered input-sm min-h-9"
                      autocapitalize="none"
                      [placeholder]="invitePurpose() === 'reset' ? 'Target user ID (required)' : 'Suggested user ID (optional)'"
                      [value]="inviteTargetUser()"
                      (input)="inviteTargetUser.set(readInput($event))"
                    />
                    @if (invitePurpose() === 'register') {
                      <input
                        type="text"
                        class="input input-bordered input-sm min-h-9"
                        placeholder="Display name (optional)"
                        [value]="inviteDisplayName()"
                        (input)="inviteDisplayName.set(readInput($event))"
                      />
                    }
                  </div>
                  <div>
                    <button type="submit" class="btn btn-primary btn-xs min-h-8" [disabled]="busy()">
                      Generate code
                    </button>
                  </div>
                </form>

                @if (createdInvite(); as created) {
                  <div class="rounded-lg border border-success/40 bg-success/10 p-3 flex flex-col gap-1.5 text-xs">
                    <strong>
                      {{ created.purpose === 'reset' ? 'One-time reset code' : 'One-time invite code' }} (shown once):
                    </strong>
                    <code class="font-mono text-sm font-bold select-all">{{ created.code }}</code>
                    <div class="flex flex-wrap gap-2 pt-1">
                      <button type="button" class="btn btn-xs btn-outline" (click)="copyCode(created.code)">
                        Copy code
                      </button>
                      <button type="button" class="btn btn-xs btn-outline" (click)="copyInviteLink(created)">
                        Copy share link
                      </button>
                    </div>
                  </div>
                }

                @if (adminLoading()) {
                  <p class="text-xs opacity-70 m-0">Loading directory…</p>
                } @else {
                  @if (adminInvites().length > 0) {
                    <div class="flex flex-col gap-1.5">
                      <span class="text-xs font-semibold opacity-75">Active codes ({{ adminInvites().length }})</span>
                      @for (inv of adminInvites(); track inv.codeHash) {
                        <div class="flex items-center justify-between gap-2 text-xs border border-base-300 rounded px-2 py-1.5">
                          <div class="min-w-0">
                            <span class="badge badge-xs mr-1">{{ inv.purpose }}</span>
                            <span>{{ inv.suggestedUserId || 'any user' }}</span>
                            @if (inv.displayName) {
                              <span class="opacity-65"> ({{ inv.displayName }})</span>
                            }
                          </div>
                          <button
                            type="button"
                            class="btn btn-ghost btn-xs text-error"
                            [disabled]="busy()"
                            (click)="onRevokeInvite(inv.codeHash)"
                          >
                            Revoke
                          </button>
                        </div>
                      }
                    </div>
                  }

                  @if (adminUsers().length > 0) {
                    <div class="flex flex-col gap-1.5">
                      <span class="text-xs font-semibold opacity-75">Users ({{ adminUsers().length }})</span>
                      @for (u of adminUsers(); track u.userId) {
                        <div class="flex items-center justify-between gap-2 text-xs border border-base-300 rounded px-2 py-1.5 flex-wrap">
                          <div class="min-w-0">
                            <strong>{{ u.displayName }}</strong>
                            <span class="opacity-65"> (&#64;{{ u.userId }})</span>
                            @if (u.role === 'admin') {
                              <span class="badge badge-xs badge-primary ml-1">admin</span>
                            }
                            @if (u.disabled) {
                              <span class="badge badge-xs badge-error ml-1">disabled</span>
                            }
                          </div>
                          <div class="flex gap-1">
                            <button
                              type="button"
                              class="btn btn-ghost btn-xs"
                              [disabled]="busy()"
                              (click)="onRevokeUserSessions(u)"
                            >
                              Revoke
                            </button>
                            <button
                              type="button"
                              class="btn btn-ghost btn-xs"
                              [class.text-error]="!u.disabled"
                              [disabled]="busy()"
                              (click)="onToggleUserDisabled(u)"
                            >
                              {{ u.disabled ? 'Enable' : 'Disable' }}
                            </button>
                          </div>
                        </div>
                      }
                    </div>
                  }
                }
              </div>
            </details>
          }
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
  readonly authMode = signal<AuthCardMode>('signin');
  readonly userIdInput = signal('');
  readonly displayNameInput = signal('');
  readonly inviteCodeInput = signal('');
  readonly passwordInput = signal('');
  readonly confirmPasswordInput = signal('');
  readonly passphraseInput = signal('');

  readonly profileNameInput = signal('');
  readonly currentPwInput = signal('');
  readonly newPwInput = signal('');
  readonly confirmNewPwInput = signal('');

  readonly adminLoading = signal(false);
  readonly adminUsers = signal<AdminUserRecord[]>([]);
  readonly adminInvites = signal<AdminInviteRecord[]>([]);
  readonly invitePurpose = signal<'register' | 'reset'>('register');
  readonly inviteRole = signal<CloudUserRole>('user');
  readonly inviteTargetUser = signal('');
  readonly inviteDisplayName = signal('');
  readonly createdInvite = signal<CreatedInviteResponse | null>(null);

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

  constructor() {
    const inviteParam = readUrlParam('invite');
    const resetParam = readUrlParam('reset');
    const userParam = readUrlParam('user');
    if (inviteParam) {
      this.authMode.set('invite');
      this.inviteCodeInput.set(inviteParam);
      if (userParam) this.userIdInput.set(userParam);
    } else if (resetParam) {
      this.authMode.set('reset');
      this.inviteCodeInput.set(resetParam);
      if (userParam) this.userIdInput.set(userParam);
    }

    effect(() => {
      const name = this.sync.displayName();
      if (name) {
        this.profileNameInput.set(name);
      }
    });
  }

  readInput(event: Event): string {
    return (event.target as HTMLInputElement).value;
  }

  setAuthMode(mode: AuthCardMode): void {
    this.authMode.set(mode);
    this.sync.lastError.set(null);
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

  async onRegister(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy()) return;
    const code = this.inviteCodeInput().trim();
    const uid = this.userIdInput().trim();
    const pw = this.passwordInput();
    if (!code || !uid || !pw) {
      this.sync.lastError.set('Invite code, User ID, and Password are required.');
      return;
    }
    if (pw.length < 8) {
      this.sync.lastError.set('Password must be at least 8 characters.');
      return;
    }
    if (pw !== this.confirmPasswordInput()) {
      this.sync.lastError.set('Passwords do not match.');
      return;
    }
    this.busy.set(true);
    try {
      const ok = await this.sync.registerAccount({
        inviteCode: code,
        userId: uid,
        displayName: this.displayNameInput().trim() || undefined,
        password: pw,
        encryptionPassphrase: this.passphraseInput() || undefined,
      });
      if (ok) {
        this.inviteCodeInput.set('');
        this.passwordInput.set('');
        this.confirmPasswordInput.set('');
        this.passphraseInput.set('');
        this.authMode.set('signin');
        this.toast.show('Account created and signed in.');
      }
    } finally {
      this.busy.set(false);
    }
  }

  async onResetPassword(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy()) return;
    const code = this.inviteCodeInput().trim();
    const uid = this.userIdInput().trim();
    const pw = this.passwordInput();
    if (!code || !uid || !pw) {
      this.sync.lastError.set('Reset code, User ID, and new password are required.');
      return;
    }
    if (pw.length < 8) {
      this.sync.lastError.set('Password must be at least 8 characters.');
      return;
    }
    if (pw !== this.confirmPasswordInput()) {
      this.sync.lastError.set('Passwords do not match.');
      return;
    }
    this.busy.set(true);
    try {
      const ok = await this.sync.resetPassword({
        code,
        userId: uid,
        newPassword: pw,
        encryptionPassphrase: this.passphraseInput() || undefined,
      });
      if (ok) {
        this.inviteCodeInput.set('');
        this.passwordInput.set('');
        this.confirmPasswordInput.set('');
        this.passphraseInput.set('');
        this.authMode.set('signin');
        this.toast.show('Password updated and signed in.');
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
      this.createdInvite.set(null);
      this.toast.show('Signed out.');
    } finally {
      this.busy.set(false);
    }
  }

  async onSignOutAll(): Promise<void> {
    const ok = await this.confirmDlg.confirm(
      'Sign out of all devices?',
      'Every browser and phone signed into this account will be logged out and local data on this device will be cleared.',
      'Sign out all',
    );
    if (!ok) return;
    this.busy.set(true);
    try {
      await this.sync.signOutAllDevices();
      this.toast.show('Signed out on all devices.');
    } finally {
      this.busy.set(false);
    }
  }

  async onSaveProfile(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy()) return;
    const name = this.profileNameInput().trim();
    if (!name) {
      this.sync.lastError.set('Display name cannot be empty.');
      return;
    }
    this.busy.set(true);
    try {
      const ok = await this.sync.updateDisplayName(name);
      if (ok) this.toast.show('Display name updated.');
    } finally {
      this.busy.set(false);
    }
  }

  async onChangePassword(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy()) return;
    const cur = this.currentPwInput();
    const next = this.newPwInput();
    if (!cur || !next) {
      this.sync.lastError.set('Enter your current and new passwords.');
      return;
    }
    if (next.length < 8) {
      this.sync.lastError.set('New password must be at least 8 characters.');
      return;
    }
    if (next !== this.confirmNewPwInput()) {
      this.sync.lastError.set('New passwords do not match.');
      return;
    }
    this.busy.set(true);
    try {
      const ok = await this.sync.changePassword(cur, next);
      if (ok) {
        this.currentPwInput.set('');
        this.newPwInput.set('');
        this.confirmNewPwInput.set('');
        this.toast.show('Password updated. Other devices were signed out.');
      }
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

  onAdminToggle(event: Event): void {
    const el = event.target as HTMLDetailsElement;
    if (el.open) {
      void this.loadAdminDirectory();
    }
  }

  async loadAdminDirectory(): Promise<void> {
    this.adminLoading.set(true);
    try {
      const dir = await this.sync.adminListDirectory();
      if (dir) {
        this.adminUsers.set(dir.users);
        this.adminInvites.set(dir.invites);
      }
    } finally {
      this.adminLoading.set(false);
    }
  }

  async onCreateInvite(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy()) return;
    this.busy.set(true);
    try {
      const created = await this.sync.adminCreateInvite({
        purpose: this.invitePurpose(),
        role: this.inviteRole(),
        suggestedUserId: this.inviteTargetUser().trim() || undefined,
        displayName: this.inviteDisplayName().trim() || undefined,
      });
      if (created) {
        this.createdInvite.set(created);
        this.inviteTargetUser.set('');
        this.inviteDisplayName.set('');
        this.toast.show(
          created.purpose === 'reset' ? 'Reset code created.' : 'Invite code created.',
        );
        await this.loadAdminDirectory();
      }
    } finally {
      this.busy.set(false);
    }
  }

  async onRevokeInvite(codeHash: string): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      const ok = await this.sync.adminRevokeInvite(codeHash);
      if (ok) {
        this.toast.show('Code revoked.');
        await this.loadAdminDirectory();
      }
    } finally {
      this.busy.set(false);
    }
  }

  async onRevokeUserSessions(user: AdminUserRecord): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    try {
      const updated = await this.sync.adminUpdateUser(user.userId, { revokeSessions: true });
      if (updated) {
        this.toast.show(`Signed out all sessions for ${user.displayName}.`);
      }
    } finally {
      this.busy.set(false);
    }
  }

  async onToggleUserDisabled(user: AdminUserRecord): Promise<void> {
    if (this.busy()) return;
    const action = user.disabled ? 'Enable' : 'Disable';
    const ok = await this.confirmDlg.confirm(
      `${action} ${user.displayName}?`,
      user.disabled
        ? `Allow ${user.userId} to sign in again.`
        : `Sign out ${user.userId} immediately and block future logins until re-enabled.`,
      action,
    );
    if (!ok) return;
    this.busy.set(true);
    try {
      const updated = await this.sync.adminUpdateUser(user.userId, { disabled: !user.disabled });
      if (updated) {
        this.toast.show(updated.disabled ? 'User disabled.' : 'User enabled.');
        await this.loadAdminDirectory();
      }
    } finally {
      this.busy.set(false);
    }
  }

  async copyCode(code: string): Promise<void> {
    const ok = await copyText(code);
    this.toast.show(ok ? 'Code copied.' : 'Copy failed — select and copy manually.');
  }

  async copyInviteLink(created: CreatedInviteResponse): Promise<void> {
    if (typeof window === 'undefined') return;
    const base = `${window.location.origin}${window.location.pathname}`;
    const key = created.purpose === 'reset' ? 'reset' : 'invite';
    const params = new URLSearchParams({ [key]: created.code });
    if (created.suggestedUserId) params.set('user', created.suggestedUserId);
    const url = `${base}?${params.toString()}`;
    const ok = await copyText(url);
    this.toast.show(ok ? 'Share link copied.' : 'Copy failed — copy the code instead.');
  }
}
