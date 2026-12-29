// Reusable PWA app shell: a top bar that tucks away on scroll, with a menu button on phones (see theme.css), auth controls, timer bar, toast, and confirm modal.

import { ChangeDetectionStrategy, Component, computed, DestroyRef, ElementRef, inject, input, signal } from '@angular/core';
import { NavigationEnd, Router, RouterLink, RouterLinkActive } from '@angular/router';
import { CloudSyncCardComponent } from './cloud-sync-card.component';
import { CloudSyncService } from './cloud-sync.service';
import { ConfirmDialogComponent } from './confirm-dialog.component';
import { ConfirmDialogService } from './confirm-dialog.service';
import { TimerBarComponent } from './timer-bar.component';
import { ToastComponent } from './toast.component';
import { ToastService } from './toast.service';

/** Outline icons drawn in a 24 × 24 box. */
export const KIT_ICONS = {
  today: 'M6 5h12a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM4 10h16M8 3v4M16 3v4',
  overview: 'M4 11l8-7 8 7v9H4zM10 20v-6h4v6',
  progress: 'M5 20v-7M12 20V5M19 20v-11',
  plan: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  book: 'M12 6c-2-2-5-2-8-2v14c3 0 6 0 8 2c2-2 5-2 8-2V4c-3 0-6 0-8 2zM12 6v14',
  cards: 'M4 8h12v12H4zM8 8V4h12v12h-4',
  quiz: 'M12 21a9 9 0 1 0 0-18a9 9 0 0 0 0 18zM9 12l2 2 4-4',
  list: 'M4 7h16M4 12h16M4 17h10',
  import: 'M12 4v11M8 11l4 4 4-4M5 20h14',
  tag: 'M4 4h8l8 8-8 8-8-8zM8 8h.01',
  settings:
    'M4 7h9M19 7h1M4 17h1M11 17h9M13.4 7a2.6 2.6 0 1 0 5.2 0a2.6 2.6 0 1 0-5.2 0M5.4 17a2.6 2.6 0 1 0 5.2 0a2.6 2.6 0 1 0-5.2 0',
} as const;

export type KitIcon = keyof typeof KIT_ICONS;

export interface KitNavItem {
  label: string;
  path: string;
  icon?: KitIcon;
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
  host: {
    '[class.has-nav]': 'hasNav()',
    '[class.nav-collapsed]': 'navCollapsed()',
    '[class.menu-open]': 'menuOpen()',
    '(focusin)': 'onFocusIn($event)',
    '(keydown.escape)': 'closeMenu(true)',
  },
  template: `
    <header class="app-header">
      @if (hasNav()) {
        <div class="app-menu-backdrop" (click)="closeMenu()"></div>
      }
      <div class="app-header-inner">
        <span class="app-brand">{{ brand() }}</span>

        @if (hasNav()) {
          <button
            type="button"
            class="app-menu-btn"
            data-testid="nav-menu-btn"
            aria-controls="app-nav"
            [attr.aria-label]="menuOpen() ? 'Close menu' : 'Open menu'"
            [attr.aria-expanded]="menuOpen()"
            (click)="menuOpen.set(!menuOpen())"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path [attr.d]="menuOpen() ? 'M6 6l12 12M18 6L6 18' : 'M4 7h16M4 12h16M4 17h16'" />
            </svg>
          </button>
          <nav id="app-nav" aria-label="Main" class="app-nav">
            @for (item of navItems(); track item.path) {
              <button
                type="button"
                class="app-tab"
                [routerLink]="item.path"
                (click)="closeMenu()"
                routerLinkActive
                #rla="routerLinkActive"
                [routerLinkActiveOptions]="{ exact: !!item.exact }"
                [attr.aria-current]="rla.isActive ? 'page' : null"
              >
                @if (item.icon) {
                  <svg viewBox="0 0 24 24" aria-hidden="true"><path [attr.d]="icons[item.icon]" /></svg>
                }
                <span>{{ item.label }}</span>
              </button>
            }
          </nav>
        }

        @if (sync.configured()) {
          <div class="app-account">
            @if (sync.signedIn()) {
              @if (sync.status() === 'offline' || sync.status() === 'error' || sync.status() === 'locked') {
                <button
                  type="button"
                  class="btn btn-ghost btn-sm px-2 gap-1.5 font-normal"
                  data-testid="nav-sync-status"
                  [attr.title]="statusTooltip()"
                  (click)="onStatusClick()"
                >
                  <span class="w-2 h-2 rounded-full flex-none" [class]="statusDotClass()"></span>
                  <span>{{ statusLabel() }}</span>
                </button>
              }
              <span class="app-greeting" data-testid="nav-greeting">{{ sync.greeting() }}</span>
              <button
                type="button"
                class="btn btn-ghost btn-sm px-2 whitespace-nowrap"
                data-testid="nav-logout-btn"
                [disabled]="loggingOut()"
                (click)="onLogoutClick()"
              >
                {{ loggingOut() ? 'Signing out…' : 'Sign out' }}
              </button>
            } @else {
              <button
                type="button"
                class="btn btn-primary btn-sm whitespace-nowrap"
                data-testid="nav-login-btn"
                (click)="onLoginClick()"
              >
                Sign in
              </button>
            }
          </div>
        }
      </div>
    </header>
    <main id="main" class="app-main">
      @if (sync.switchingAccount()) {
        <section class="max-w-md w-full mx-auto pt-8 text-center" data-testid="account-switching">
          <p class="text-sm opacity-75 m-0">Switching account…</p>
        </section>
      } @else if (requireAuth() && (!sync.signedIn() || sync.status() === 'locked')) {
        <section class="max-w-md w-full mx-auto pt-4 flex flex-col gap-3" data-testid="auth-gate">
          <div class="text-center flex flex-col gap-1">
            <h1 class="text-2xl font-bold tracking-tight m-0">{{ brand() }}</h1>
            <p class="text-sm opacity-75 m-0">
              {{ sync.signedIn() ? 'Enter your passphrase to unlock.' : 'Sign in to continue.' }}
            </p>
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

  readonly icons = KIT_ICONS;
  readonly loggingOut = signal(false);
  readonly navCollapsed = signal(false);
  readonly menuOpen = signal(false);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private scrollAnchor = 0;

  /** Navigation stays hidden until a sign-in-only app is unlocked. */
  readonly hasNav = computed(
    () =>
      this.navItems().length > 0 &&
      (!this.requireAuth() || (this.sync.signedIn() && this.sync.status() !== 'locked')),
  );

  constructor() {
    if (typeof window === 'undefined') return;
    const onScroll = () => this.onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    const sub = this.router.events.subscribe(e => {
      if (!(e instanceof NavigationEnd)) return;
      this.closeMenu();
      this.showNav();
    });
    inject(DestroyRef).onDestroy(() => {
      window.removeEventListener('scroll', onScroll);
      sub.unsubscribe();
    });
  }

  /** Scrolling down hides the menu; a small scroll up, or reaching the top, brings it back. */
  private onScroll(): void {
    if (this.menuOpen()) return;
    const max = document.documentElement.scrollHeight - window.innerHeight;
    // iPhones report positions past both ends while the page bounces.
    const y = Math.max(0, Math.min(window.scrollY, max));
    const collapsed = this.navCollapsed();
    if (y < 48 || (collapsed && y < this.scrollAnchor - 12)) {
      this.navCollapsed.set(false);
      this.scrollAnchor = y;
    } else if (!collapsed && y > this.scrollAnchor + 32) {
      this.navCollapsed.set(true);
      this.scrollAnchor = y;
    } else {
      this.scrollAnchor = collapsed ? Math.max(this.scrollAnchor, y) : Math.min(this.scrollAnchor, y);
    }
  }

  closeMenu(refocus = false): void {
    if (!this.menuOpen()) return;
    this.menuOpen.set(false);
    if (refocus) this.host.nativeElement.querySelector<HTMLElement>('.app-menu-btn')?.focus();
  }

  private showNav(): void {
    this.navCollapsed.set(false);
    this.scrollAnchor = typeof window === 'undefined' ? 0 : window.scrollY;
  }

  /** Someone moving through the page by keyboard always gets the menu back at its edge. */
  onFocusIn(event: FocusEvent): void {
    if ((event.target as HTMLElement | null)?.closest('.app-header')) this.showNav();
  }

  statusLabel(): string {
    switch (this.sync.status()) {
      case 'offline':
        return 'Offline';
      case 'error':
        return 'Retry';
      case 'locked':
        return 'Locked';
      default:
        return '';
    }
  }

  statusDotClass(): string {
    if (this.sync.status() === 'offline') return 'bg-warning';
    return 'bg-error';
  }

  statusTooltip(): string {
    if (this.sync.status() === 'locked') return 'Account locked — enter passphrase';
    if (this.sync.status() === 'error') return `${this.sync.lastError() || 'Connection issue'} — click to retry`;
    return 'Offline — changes saved locally';
  }

  onStatusClick(): void {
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
        'You have unsaved offline changes. Signing out will clear local data on this device.',
        'Sign out',
      );
      if (!ok) return;
    }
    this.loggingOut.set(true);
    try {
      await this.sync.signOut({ eraseLocal: true });
      void this.router.navigateByUrl('/');
      this.toast.show('Signed out.');
    } finally {
      this.loggingOut.set(false);
    }
  }
}
