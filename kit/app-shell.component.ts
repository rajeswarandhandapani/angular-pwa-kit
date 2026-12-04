// Reusable PWA app shell with sticky header, router navigation tabs, cloud auth controls, timer bar, toast, and confirm modal.

import { ChangeDetectionStrategy, Component, inject, input, signal } from '@angular/core';
import { Router, RouterLink, RouterLinkActive } from '@angular/router';
import { CloudSyncCardComponent } from './cloud-sync-card.component';
import { CloudSyncService } from './cloud-sync.service';
import { ConfirmDialogComponent } from './confirm-dialog.component';
import { ConfirmDialogService } from './confirm-dialog.service';
import { TimerBarComponent } from './timer-bar.component';
import { ToastComponent } from './toast.component';
import { ToastService } from './toast.service';

export interface KitNavItem {
  label: string;
  path: string;
  exact?: boolean;
}

@Component({
  selector: 'kit-app-shell',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    RouterLink,
    RouterLinkActive,
    CloudSyncCardComponent,
    TimerBarComponent,
    ToastComponent,
    ConfirmDialogComponent,
  ],
  template: `
    <header class="app-header">
      <div class="app-header-inner">
        <span class="font-bold tracking-tight whitespace-nowrap order-1">{{ brand() }}</span>

        @if (!requireAuth() || sync.signedIn()) {
          <nav aria-label="Main" class="app-nav flex gap-1 overflow-x-auto order-3 sm:order-2 w-full sm:w-auto">
            @for (item of navItems(); track item.path) {
              <button
                type="button"
                [routerLink]="item.path"
                routerLinkActive
                #rla="routerLinkActive"
                [routerLinkActiveOptions]="{ exact: !!item.exact }"
                [attr.aria-current]="rla.isActive ? 'page' : null"
                class="btn btn-ghost btn-sm min-h-10 whitespace-nowrap font-normal"
                [class.btn-active]="rla.isActive"
                [class.font-semibold]="rla.isActive"
              >
                {{ item.label }}
              </button>
            }
          </nav>
        }

        @if (sync.configured()) {
          <div class="flex items-center gap-1.5 sm:gap-2 ml-auto order-2 sm:order-3 min-w-0">
            @if (sync.signedIn()) {
              <button
                type="button"
                class="btn btn-ghost btn-xs px-1.5 min-h-8 gap-1.5 font-normal"
                data-testid="nav-sync-status"
                [attr.title]="syncTooltip()"
                [attr.aria-label]="'Sync status: ' + syncLabel()"
                [disabled]="sync.status() === 'syncing'"
                (click)="onSyncStatusClick()"
              >
                <span class="w-2 h-2 rounded-full flex-none" [class]="syncDotClass()"></span>
                <span class="hidden sm:inline text-xs opacity-75">{{ syncLabel() }}</span>
              </button>
              <span
                class="text-xs sm:text-sm font-medium opacity-85 truncate max-w-[140px] sm:max-w-none"
                data-testid="nav-greeting"
              >
                {{ sync.greeting() }}
              </span>
              <button
                type="button"
                class="btn btn-ghost btn-xs sm:btn-sm min-h-9 whitespace-nowrap"
                data-testid="nav-logout-btn"
                [disabled]="loggingOut()"
                (click)="onLogoutClick()"
              >
                {{ loggingOut() ? 'Signing out…' : 'Logout' }}
              </button>
            } @else {
              <button
                type="button"
                class="btn btn-primary btn-xs sm:btn-sm min-h-9 whitespace-nowrap"
                data-testid="nav-login-btn"
                (click)="onLoginClick()"
              >
                Login
              </button>
            }
          </div>
        }
      </div>
    </header>
    <main id="main" class="app-main">
      @if (requireAuth() && !sync.signedIn()) {
        <section class="max-w-md w-full mx-auto pt-4 flex flex-col gap-3" data-testid="auth-gate">
          <div class="text-center flex flex-col gap-1">
            <h1 class="text-2xl font-bold tracking-tight m-0">{{ brand() }}</h1>
            <p class="text-sm opacity-75 m-0">Sign in to view and sync your data across devices.</p>
          </div>
          <kit-cloud-sync-card />
        </section>
      } @else {
        <ng-content />
      }
    </main>
    <kit-timer-bar />
    <kit-toast />
    <kit-confirm-dialog />
  `,
})
export class AppShellComponent {
  readonly brand = input.required<string>();
  readonly navItems = input.required<KitNavItem[]>();
  readonly requireAuth = input(false);

  readonly sync = inject(CloudSyncService);
  private readonly confirmDlg = inject(ConfirmDialogService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);

  readonly loggingOut = signal(false);

  syncLabel(): string {
    if (this.sync.status() === 'syncing') return 'Syncing';
    if (this.sync.hasPending()) return 'Saving';
    switch (this.sync.status()) {
      case 'offline':
        return 'Offline';
      case 'error':
        return 'Retry';
      case 'locked':
        return 'Locked';
      default:
        return 'Synced';
    }
  }

  syncDotClass(): string {
    if (this.sync.status() === 'syncing') return 'bg-info animate-pulse';
    if (this.sync.hasPending() || this.sync.status() === 'offline') return 'bg-warning';
    if (this.sync.status() === 'error' || this.sync.status() === 'locked') return 'bg-error';
    return 'bg-success';
  }

  syncTooltip(): string {
    if (this.sync.status() === 'locked') return 'Encrypted sync locked — unlock on Data page';
    if (this.sync.status() === 'error') {
      return `${this.sync.lastError() || 'Sync failed'} — click to retry`;
    }
    if (this.sync.status() === 'offline') return 'Offline — changes saved locally';
    if (this.sync.hasPending()) return 'Saving pending changes…';
    if (this.sync.status() === 'syncing') return 'Syncing with cloud…';
    return 'Synced with cloud — click to sync now';
  }

  onSyncStatusClick(): void {
    if (this.sync.status() === 'locked') {
      void this.router.navigateByUrl('/data');
      return;
    }
    void this.sync.syncNow();
  }

  onLoginClick(): void {
    if (this.requireAuth()) {
      if (typeof window !== 'undefined') window.scrollTo(0, 0);
      if (typeof document !== 'undefined') {
        (document.getElementById('cloud-sync-userid') as HTMLInputElement | null)?.focus();
      }
      return;
    }
    void this.router.navigateByUrl('/data');
  }

  async onLogoutClick(): Promise<void> {
    if (this.loggingOut()) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine && this.sync.hasUnsyncedChanges()) {
      const ok = await this.confirmDlg.confirm(
        'Sign out while offline?',
        'You have unsynced changes. Signing out will erase local data on this device.',
        'Sign out',
      );
      if (!ok) return;
    }
    this.loggingOut.set(true);
    try {
      await this.sync.signOut({ eraseLocal: true });
      void this.router.navigateByUrl('/');
      this.toast.show('Signed out and cleared local copy.');
    } finally {
      this.loggingOut.set(false);
    }
  }
}
