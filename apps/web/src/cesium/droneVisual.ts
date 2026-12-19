import type { EditorTheme } from '@open-wayline/sdk/protocol';

const droneSvgCache = new Map<string, string>();
const badgeSvgCache = new Map<string, string>();
const toSvgUri = (svg: string): string => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

export function createDroneSvgDataUrl(accent = '#38bdf8'): string {
  const cached = droneSvgCache.get(accent);
  if (cached) return cached;
  const rotors = ([[22, 24, accent], [74, 24, accent], [22, 72, '#10b981'], [74, 72, '#10b981']] as const)
    .map(([cx, cy, c]) => `<circle cx="${cx}" cy="${cy}" r="13" fill="#0f172a" fill-opacity="0.82" stroke="${c}" stroke-width="2.5"/><circle cx="${cx}" cy="${cy}" r="3" fill="${c}"/>`)
    .join('');
  const url = toSvgUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">` +
      `<defs><radialGradient id="glow" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="${accent}" stop-opacity="0.45"/><stop offset="100%" stop-color="${accent}" stop-opacity="0"/></radialGradient></defs>` +
      `<circle cx="48" cy="48" r="44" fill="url(#glow)"/>` +
      `<line x1="22" y1="24" x2="74" y2="72" stroke="#cbd5e1" stroke-width="4.5" stroke-linecap="round"/>` +
      `<line x1="74" y1="24" x2="22" y2="72" stroke="#cbd5e1" stroke-width="4.5" stroke-linecap="round"/>` +
      rotors +
      `<polygon points="48,26 60,44 56,64 40,64 36,44" fill="#0f172a" stroke="#f8fafc" stroke-width="2.5"/>` +
      `<polygon points="48,14 55,28 48,24 41,28" fill="#f59e0b"/><circle cx="48" cy="46" r="4.5" fill="${accent}"/></svg>`,
  );
  if (droneSvgCache.size >= 256) droneSvgCache.clear();
  droneSvgCache.set(accent, url);
  return url;
}

export function createWaypointBadgeDataUrl(index: number, selected: boolean, hasError = false, theme: EditorTheme = 'dark'): string {
  const safeIdx = Number.isFinite(index) ? Math.max(0, Math.trunc(index)) : 0;
  const safeTheme: EditorTheme = theme === 'light' ? 'light' : 'dark';
  const key = `${safeIdx}:${selected ? 1 : 0}:${hasError ? 1 : 0}:${safeTheme}`;
  const cached = badgeSvgCache.get(key);
  if (cached) return cached;
  const isLight = safeTheme === 'light';
  const fill = hasError ? '#dc2626' : selected ? (isLight ? '#d97706' : '#f59e0b') : isLight ? '#0369a1' : '#0ea5e9';
  const ring = selected ? '#fef3c7' : isLight ? '#ffffff' : '#e0f2fe';
  const label = String(safeIdx + 1);
  const url = toSvgUri(
    `<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 44 44">` +
      `<circle cx="22" cy="22" r="${selected ? 18 : 15}" fill="${fill}" stroke="${ring}" stroke-width="${selected ? 3.5 : 2.5}"/>` +
      `<text x="22" y="27" text-anchor="middle" font-family="Inter,Arial,sans-serif" font-size="${label.length > 2 ? 12 : 14}" font-weight="700" fill="#ffffff">${label}</text></svg>`,
  );
  if (badgeSvgCache.size > 4000) badgeSvgCache.clear();
  badgeSvgCache.set(key, url);
  return url;
}
