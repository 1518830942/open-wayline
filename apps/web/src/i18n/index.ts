import { computed, ref } from 'vue';
import { en, type I18nSchema } from './en';
import { zh } from './zh';

export type Locale = 'en' | 'zh';
const STORAGE_KEY = 'openwayline:locale';

function detectInitialLocale(): Locale {
  try {
    const params = new URLSearchParams(window.location.search);
    const candidate = params.get('locale') ?? params.get('lang') ?? localStorage.getItem(STORAGE_KEY);
    if (candidate === 'zh' || candidate === 'en') return candidate;
  } catch { /* ignore storage access issues */ }
  return 'en';
}

export const locale = ref<Locale>(detectInitialLocale());
export const messages = computed<I18nSchema>(() => (locale.value === 'zh' ? zh : en));

export function setLocale(next: Locale): void {
  if (next !== 'en' && next !== 'zh') return;
  locale.value = next;
  try { localStorage.setItem(STORAGE_KEY, next); } catch { /* ignore */ }
  if (typeof document !== 'undefined') document.documentElement.lang = next;
}

export function toggleLocale(): void {
  setLocale(locale.value === 'en' ? 'zh' : 'en');
}
