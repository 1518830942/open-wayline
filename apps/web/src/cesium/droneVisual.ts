import type { EditorTheme } from '@open-wayline/sdk/protocol';

/**
 * Clean-room procedural SVG data URI generators for the 3D simulated quadcopter
 * and waypoint markers (100% original procedural vectors, zero external assets),
 * memoized for zero per-frame / per-drag SVG re-encoding overhead.
 */

const droneSvgCache = new Map<string, string>();
const badgeSvgCache = new Map<string, string>();

export function createDroneSvgDataUrl(accent = '#38bdf8'): string {
  const cached = droneSvgCache.get(accent);
  if (cached) return cached;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">
    <defs>
      <radialGradient id="glow" cx="50%" cy="50%" r="50%">
        <stop offset="0%" stop-color="${accent}" stop-opacity="0.45"/>
        <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <circle cx="48" cy="48" r="44" fill="url(#glow)"/>
    <line x1="22" y1="24" x2="74" y2="72" stroke="#cbd5e1" stroke-width="4.5" stroke-linecap="round"/>
    <line x1="74" y1="24" x2="22" y2="72" stroke="#cbd5e1" stroke-width="4.5" stroke-linecap="round"/>
    <circle cx="22" cy="24" r="13" fill="#0f172a" fill-opacity="0.82" stroke="${accent}" stroke-width="2.5"/>
    <circle cx="74" cy="24" r="13" fill="#0f172a" fill-opacity="0.82" stroke="${accent}" stroke-width="2.5"/>
    <circle cx="22" cy="72" r="13" fill="#0f172a" fill-opacity="0.82" stroke="#10b981" stroke-width="2.5"/>
    <circle cx="74" cy="72" r="13" fill="#0f172a" fill-opacity="0.82" stroke="#10b981" stroke-width="2.5"/>
    <circle cx="22" cy="24" r="3" fill="${accent}"/>
    <circle cx="74" cy="24" r="3" fill="${accent}"/>
    <circle cx="22" cy="72" r="3" fill="#10b981"/>
    <circle cx="74" cy="72" r="3" fill="#10b981"/>
    <polygon points="48,26 60,44 56,64 40,64 36,44" fill="#0f172a" stroke="#f8fafc" stroke-width="2.5"/>
    <polygon points="48,14 55,28 48,24 41,28" fill="#f59e0b"/>
    <circle cx="48" cy="46" r="4.5" fill="${accent}"/>
  </svg>`;
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  droneSvgCache.set(accent, url);
  return url;
}

export function createWaypointBadgeDataUrl(
  index: number,
  selected: boolean,
  hasError = false,
  theme: EditorTheme = 'dark',
): string {
  const key = `${index}:${selected ? 1 : 0}:${hasError ? 1 : 0}:${theme}`;
  const cached = badgeSvgCache.get(key);
  if (cached) return cached;

  const isLight = theme === 'light';
  const fill = hasError
    ? '#dc2626'
    : selected
      ? isLight
        ? '#d97706'
        : '#f59e0b'
      : isLight
        ? '#0369a1'
        : '#0ea5e9';
  const ring = selected ? '#fef3c7' : isLight ? '#ffffff' : '#e0f2fe';
  const label = String(index + 1);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 44 44">
    <circle cx="22" cy="22" r="${selected ? 18 : 15}" fill="${fill}" stroke="${ring}" stroke-width="${selected ? 3.5 : 2.5}"/>
    <text x="22" y="27" text-anchor="middle" font-family="Inter,Arial,sans-serif" font-size="${label.length > 2 ? 12 : 14}" font-weight="700" fill="#ffffff">${label}</text>
  </svg>`;
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

  // Bound cache size cleanly so very large missions never grow unbounded
  if (badgeSvgCache.size > 4000) {
    badgeSvgCache.clear();
  }
  badgeSvgCache.set(key, url);
  return url;
}
