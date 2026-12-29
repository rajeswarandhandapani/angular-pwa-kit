// Manages DaisyUI theme switching with OS auto-fallback ('system') and localStorage persistence.

import { Injectable, signal } from '@angular/core';

export const KIT_THEMES = [
  { id: 'system', label: 'Match device' },
  { id: 'light', label: 'Light' },
  { id: 'dark', label: 'Dark' },
] as const;

export type KitThemeId = (typeof KIT_THEMES)[number]['id'];

const STORAGE_KEY = 'pwa-kit-theme';
const VALID_IDS = new Set<string>(KIT_THEMES.map(t => t.id));

/** Themes offered before kit 1.1. Saved and cloud-synced choices keep their light or dark side. */
const RETIRED: Readonly<Record<string, KitThemeId>> = {
  nord: 'light',
  corporate: 'light',
  emerald: 'light',
  winter: 'light',
  dim: 'dark',
  sunset: 'dark',
};

const toThemeId = (id: string): KitThemeId =>
  VALID_IDS.has(id) ? (id as KitThemeId) : (RETIRED[id] ?? 'system');

@Injectable({ providedIn: 'root' })
export class ThemeService {
  readonly theme = signal<KitThemeId>(this.readStored());
  private onChange: ((id: KitThemeId) => void) | null = null;

  constructor() {
    this.apply(this.theme());
  }

  setChangeListener(listener: (id: KitThemeId) => void): void {
    this.onChange = listener;
  }

  setTheme(next: string, opts?: { silent?: boolean }): void {
    const valid = toThemeId(next);
    this.theme.set(valid);
    this.apply(valid);
    try {
      if (valid === 'system') localStorage.removeItem(STORAGE_KEY);
      else localStorage.setItem(STORAGE_KEY, valid);
    } catch { }
    if (!opts?.silent) {
      this.onChange?.(valid);
    }
  }

  private readStored(): KitThemeId {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) return toThemeId(saved);
    } catch { }
    return 'system';
  }

  private apply(id: KitThemeId): void {
    if (typeof document === 'undefined') return;
    if (id === 'system') document.documentElement.removeAttribute('data-theme');
    else document.documentElement.setAttribute('data-theme', id);
  }
}
