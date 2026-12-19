import type { Mission, NoFlyZone } from '@open-wayline/core';

export const DEFAULT_SERVER_API_URL = 'http://localhost:3100/api';

export class ServerHttpError extends Error {
  constructor(readonly status: number, message: string, readonly serverCode?: string) {
    super(message);
    this.name = 'ServerHttpError';
  }
}

/** Tracks server-known mission IDs so initial saves POST (201) and updates PUT (200) without 404 noise. */
const knownServerMissionIds = new Set<string>();
const trimBase = (baseUrl: string): string => {
  const trimmed = baseUrl.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed.charCodeAt(end - 1) === 47) end -= 1;
  return end === trimmed.length ? trimmed : trimmed.slice(0, end);
};
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));

async function parseServerHttpError(res: Response, fallbackPrefix: string): Promise<ServerHttpError> {
  let detail = `${fallbackPrefix} (HTTP ${res.status})`;
  let code: string | undefined;
  try {
    const body = (await res.json()) as { message?: string; code?: string; error?: string | { message?: string; code?: string } };
    if (typeof body.error === 'object' && body.error) {
      if (body.error.message) detail = body.error.message;
      if (body.error.code) code = body.error.code;
    } else if (typeof body.error === 'string') detail = body.error;
    else if (typeof body.message === 'string') detail = body.message;
    if (!code && typeof body.code === 'string') code = body.code;
  } catch { /* ignore non-JSON body */ }
  return new ServerHttpError(res.status, detail, code);
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 3500): Promise<Response> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...init, signal: controller.signal }); }
  finally { globalThis.clearTimeout(timer); }
}

async function parseJsonOrThrow(res: Response, fallbackMsg: string): Promise<unknown> {
  try { return await res.json(); }
  catch { throw new ServerHttpError(res.status, fallbackMsg); }
}

async function unwrapMission(res: Response): Promise<Mission> {
  const body = await parseJsonOrThrow(res, 'Server returned invalid JSON');
  if (!isRecord(body)) throw new ServerHttpError(res.status, 'Server returned invalid mission payload');
  const candidate = 'mission' in body ? body.mission : body;
  if (!isRecord(candidate) || typeof candidate.id !== 'string') {
    throw new ServerHttpError(res.status, 'Server returned invalid mission object');
  }
  return candidate as unknown as Mission;
}

function unwrapList<T extends { id: string }>(data: unknown, key: string): T[] {
  const raw = Array.isArray(data)
    ? data
    : isRecord(data) && Array.isArray(data[key])
      ? data[key]
      : isRecord(data) && Array.isArray(data.items)
        ? data.items
        : [];
  return raw.filter((item): item is T => isRecord(item) && typeof item.id === 'string');
}

export async function checkServerHealth(baseUrl = DEFAULT_SERVER_API_URL): Promise<boolean> {
  try { return (await fetchWithTimeout(`${trimBase(baseUrl)}/health`, { method: 'GET' }, 1800)).ok; }
  catch { return false; }
}

export async function fetchMissionsFromServer(baseUrl = DEFAULT_SERVER_API_URL): Promise<Mission[]> {
  const res = await fetchWithTimeout(`${trimBase(baseUrl)}/missions`, { method: 'GET' });
  if (!res.ok) throw await parseServerHttpError(res, 'Server list failed');
  const list = unwrapList<Mission>(await parseJsonOrThrow(res, 'Server returned invalid mission list JSON'), 'missions');
  for (const m of list) if (m.id) knownServerMissionIds.add(m.id);
  return list;
}

export async function fetchMissionByIdFromServer(id: string, baseUrl = DEFAULT_SERVER_API_URL): Promise<Mission> {
  const res = await fetchWithTimeout(`${trimBase(baseUrl)}/missions/${encodeURIComponent(id)}`, { method: 'GET' });
  if (res.status === 404) {
    knownServerMissionIds.delete(id);
    throw await parseServerHttpError(res, 'Mission not found on server');
  }
  if (!res.ok) throw await parseServerHttpError(res, 'Server fetch failed');
  const mission = await unwrapMission(res);
  if (mission?.id) knownServerMissionIds.add(mission.id);
  return mission;
}

export async function saveMissionToServer(mission: Mission, baseUrl = DEFAULT_SERVER_API_URL): Promise<Mission> {
  const base = trimBase(baseUrl);
  const putUrl = `${base}/missions/${encodeURIComponent(mission.id)}`;
  const send = (url: string, method: 'POST' | 'PUT') =>
    fetchWithTimeout(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(mission) });

  if (knownServerMissionIds.has(mission.id)) {
    const putRes = await send(putUrl, 'PUT');
    if (putRes.ok) return unwrapMission(putRes);
    if (putRes.status !== 404) throw await parseServerHttpError(putRes, 'Server save failed');
    knownServerMissionIds.delete(mission.id);
  }
  const postRes = await send(`${base}/missions`, 'POST');
  if (postRes.ok) { knownServerMissionIds.add(mission.id); return unwrapMission(postRes); }
  if (postRes.status === 409) {
    knownServerMissionIds.add(mission.id);
    const putRes = await send(putUrl, 'PUT');
    if (putRes.ok) return unwrapMission(putRes);
    throw await parseServerHttpError(putRes, 'Server update failed');
  }
  throw await parseServerHttpError(postRes, 'Server save failed');
}

export async function fetchNfzFromServer(baseUrl = DEFAULT_SERVER_API_URL): Promise<NoFlyZone[]> {
  const res = await fetchWithTimeout(`${trimBase(baseUrl)}/nfz`, { method: 'GET' });
  if (!res.ok) return [];
  try { return unwrapList<NoFlyZone>(await res.json(), 'nfzs'); }
  catch { return []; }
}
