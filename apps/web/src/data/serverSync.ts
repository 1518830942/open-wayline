import type { Mission, NoFlyZone } from '@open-wayline/core';

export const DEFAULT_SERVER_API_URL = 'http://localhost:3100/api';

export class ServerHttpError extends Error {
  readonly status: number;
  readonly serverCode?: string;

  constructor(status: number, message: string, serverCode?: string) {
    super(message);
    this.name = 'ServerHttpError';
    this.status = status;
    this.serverCode = serverCode;
  }
}

/**
 * Tracks mission IDs known to exist on the configured server so initial saves
 * issue clean `POST` (201) calls and subsequent saves issue `PUT` (200) calls
 * without triggering noisy HTTP 404 responses in the browser console.
 */
const knownServerMissionIds = new Set<string>();

async function parseServerHttpError(res: Response, fallbackPrefix: string): Promise<ServerHttpError> {
  let detail = `${fallbackPrefix} (HTTP ${res.status})`;
  let code: string | undefined;
  try {
    const body = (await res.json()) as {
      message?: string;
      code?: string;
      error?: string | { message?: string; code?: string };
    };
    if (typeof body.error === 'object' && body.error) {
      if (body.error.message) detail = body.error.message;
      if (body.error.code) code = body.error.code;
    } else if (typeof body.error === 'string') {
      detail = body.error;
    } else if (typeof body.message === 'string') {
      detail = body.message;
    }
    if (!code && typeof body.code === 'string') {
      code = body.code;
    }
  } catch {
    // ignore non-json error body
  }
  return new ServerHttpError(res.status, detail, code);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 3500,
): Promise<Response> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    globalThis.clearTimeout(timer);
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
    throw await parseServerHttpError(res, 'Server list failed');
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

export async function fetchMissionByIdFromServer(
  id: string,
  baseUrl = DEFAULT_SERVER_API_URL,
): Promise<Mission> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const res = await fetchWithTimeout(`${cleanBase}/missions/${encodeURIComponent(id)}`, {
    method: 'GET',
  });
  if (res.status === 404) {
    knownServerMissionIds.delete(id);
    throw await parseServerHttpError(res, 'Mission not found on server');
  }
  if (!res.ok) {
    throw await parseServerHttpError(res, 'Server fetch failed');
  }
  const body = (await res.json()) as { mission?: Mission } | Mission;
  const mission = 'mission' in body && body.mission ? body.mission : (body as Mission);
  if (mission?.id) {
    knownServerMissionIds.add(mission.id);
  }
  return mission;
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
      throw await parseServerHttpError(putRes, 'Server save failed');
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
    throw await parseServerHttpError(putRes, 'Server update failed');
  }

  throw await parseServerHttpError(postRes, 'Server save failed');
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
