import { ref, computed } from 'vue';
import { en, type I18nSchema } from './en';
import { zh } from './zh';

export type Locale = 'en' | 'zh';

const STORAGE_KEY = 'openwayline:locale';

function detectInitialLocale(): Locale {
  try {
    const params = new URLSearchParams(window.location.search);
    const urlLocale = params.get('locale') ?? params.get('lang');
    if (urlLocale === 'zh' || urlLocale === 'en') return urlLocale;
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') return saved;
  } catch {
    // ignore storage access issues
  }
  return 'en';
}

export const locale = ref<Locale>(detectInitialLocale());

export const messages = computed<I18nSchema>(() => (locale.value === 'zh' ? zh : en));

export function setLocale(next: Locale): void {
  locale.value = next;
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // ignore
  }
  document.documentElement.lang = next;
}

export function toggleLocale(): void {
  setLocale(locale.value === 'en' ? 'zh' : 'en');
}
