import type { Mission, NoFlyZone } from '@open-wayline/core';

export const DEFAULT_SERVER_API_URL = 'http://localhost:3100/api';

/**
 * Tracks mission IDs known to exist on the configured server so initial saves
 * issue clean `POST` (201) calls and subsequent saves issue `PUT` (200) calls
 * without triggering noisy HTTP 404 responses in the browser console.
 */
const knownServerMissionIds = new Set<string>();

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
    const res = await fetchWithTimeout(`${cleanBase}/health`, { method: 'GET' }, 1800);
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
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data.missions)
      ? data.missions
      : Array.isArray(data.items)
        ? data.items
        : [];
  for (const m of list) {
    if (m.id) knownServerMissionIds.add(m.id);
  }
  return list;
}

export async function saveMissionToServer(
  mission: Mission,
  baseUrl = DEFAULT_SERVER_API_URL,
): Promise<Mission> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const payload = JSON.stringify(mission);

  // If already known on the server, update via PUT first; otherwise create via POST first (avoids noisy 404)
  if (knownServerMissionIds.has(mission.id)) {
    const putRes = await fetchWithTimeout(`${cleanBase}/missions/${encodeURIComponent(mission.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    if (putRes.ok) {
      const body = (await putRes.json()) as { mission?: Mission } | Mission;
      return 'mission' in body && body.mission ? body.mission : (body as Mission);
    }
    if (putRes.status !== 404) {
      throw new Error(`Server save failed (HTTP ${putRes.status})`);
    }
    knownServerMissionIds.delete(mission.id);
  }

  const postRes = await fetchWithTimeout(`${cleanBase}/missions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
  });
  if (postRes.ok) {
    knownServerMissionIds.add(mission.id);
    const body = (await postRes.json()) as { mission?: Mission } | Mission;
    return 'mission' in body && body.mission ? body.mission : (body as Mission);
  }

  // Handle 409 Conflict cleanly by updating the existing record via PUT
  if (postRes.status === 409) {
    knownServerMissionIds.add(mission.id);
    const putRes = await fetchWithTimeout(`${cleanBase}/missions/${encodeURIComponent(mission.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    });
    if (putRes.ok) {
      const body = (await putRes.json()) as { mission?: Mission } | Mission;
      return 'mission' in body && body.mission ? body.mission : (body as Mission);
    }
    throw new Error(`Server update failed (HTTP ${putRes.status})`);
  }

  throw new Error(`Server save failed (HTTP ${postRes.status})`);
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
