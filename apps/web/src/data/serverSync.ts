import type { Mission, NoFlyZone } from '@open-wayline/core';

export const DEFAULT_SERVER_API_URL = 'http://localhost:3100/api';

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 3500,
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    window.clearTimeout(timer);
  }
}

export async function checkServerHealth(baseUrl = DEFAULT_SERVER_API_URL): Promise<boolean> {
  try {
    const cleanBase = baseUrl.replace(/\/+$/, '');
    const res = await fetchWithTimeout(`${cleanBase}/health`, { method: 'GET' }, 2500);
    return res.ok;
  } catch {
    return false;
  }
}

export async function fetchMissionsFromServer(
  baseUrl = DEFAULT_SERVER_API_URL,
): Promise<Mission[]> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const res = await fetchWithTimeout(`${cleanBase}/missions`, { method: 'GET' });
  if (!res.ok) {
    throw new Error(`Server returned HTTP ${res.status}`);
  }
  const data = (await res.json()) as { missions?: Mission[]; items?: Mission[] } | Mission[];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.missions)) return data.missions;
  if (Array.isArray(data.items)) return data.items;
  return [];
}

export async function saveMissionToServer(
  mission: Mission,
  baseUrl = DEFAULT_SERVER_API_URL,
): Promise<Mission> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const putRes = await fetchWithTimeout(`${cleanBase}/missions/${encodeURIComponent(mission.id)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(mission),
  });
  if (putRes.ok) {
    const body = (await putRes.json()) as { mission?: Mission } | Mission;
    return 'mission' in body && body.mission ? body.mission : (body as Mission);
  }
  const postRes = await fetchWithTimeout(`${cleanBase}/missions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(mission),
  });
  if (!postRes.ok) {
    throw new Error(`Server save failed (HTTP ${postRes.status})`);
  }
  const body = (await postRes.json()) as { mission?: Mission } | Mission;
  return 'mission' in body && body.mission ? body.mission : (body as Mission);
}

export async function fetchNfzFromServer(
  baseUrl = DEFAULT_SERVER_API_URL,
): Promise<NoFlyZone[]> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const res = await fetchWithTimeout(`${cleanBase}/nfz`, { method: 'GET' });
  if (!res.ok) return [];
  const data = (await res.json()) as { nfzs?: NoFlyZone[]; items?: NoFlyZone[] } | NoFlyZone[];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.nfzs)) return data.nfzs;
  if (Array.isArray(data.items)) return data.items;
  return [];
}
