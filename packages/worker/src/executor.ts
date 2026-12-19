import {
  compileMissionToKmz, computeCameraFrustum, parseGeoTiffDem, parseKmzToMission,
  planMission, validateDjiWpmlCompliance,
  type CompileKmzOptions, type ElevationGrid, type NoFlyZone, type PlanMissionOptions,
} from '@open-wayline/core';
import type { WorkerMethod, WorkerRequestMap, WorkerResultMap } from './protocol.js';

let cachedElevationGrid: ElevationGrid | undefined;
let cachedNoFlyZones: NoFlyZone[] | undefined;
let cachedContextRevision = 0;

function applyContextUpdate(p: WorkerRequestMap['setContext']): void {
  if (typeof p.revision === 'number') {
    if (!(p.revision >= cachedContextRevision)) return;
    cachedContextRevision = p.revision;
  } else {
    cachedContextRevision += 1;
  }
  if ('elevationGrid' in p) cachedElevationGrid = p.elevationGrid ?? undefined;
  if ('noFlyZones' in p) cachedNoFlyZones = p.noFlyZones;
}

function resolveMissionOptions<T extends PlanMissionOptions | CompileKmzOptions>(p: {
  options?: T; useCachedContext?: boolean; contextUpdate?: WorkerRequestMap['setContext'];
}): T | undefined {
  if (p.contextUpdate) applyContextUpdate(p.contextUpdate);
  if (!p.useCachedContext) return p.options;
  const dem = p.options?.elevationGrid !== undefined ? p.options.elevationGrid : cachedElevationGrid;
  const nfzs = p.options?.noFlyZones !== undefined ? p.options.noFlyZones : cachedNoFlyZones;
  if (dem === undefined && nfzs === undefined && !p.options) return undefined;
  return {
    ...(p.options ?? {}),
    ...(dem !== undefined ? { elevationGrid: dem } : {}),
    ...(nfzs !== undefined ? { noFlyZones: nfzs } : {}),
  } as T;
}

export async function executeWorkerTask<M extends WorkerMethod>(
  method: M,
  payload: WorkerRequestMap[M],
): Promise<{ result: WorkerResultMap[M]; transferables: Transferable[] }> {
  const ok = (result: unknown, transferables: Transferable[] = []) => ({
    result: result as WorkerResultMap[M], transferables,
  });

  switch (method) {
    case 'setContext':
      applyContextUpdate(payload as WorkerRequestMap['setContext']);
      return ok({ cachedDem: Boolean(cachedElevationGrid), cachedNfzCount: cachedNoFlyZones?.length ?? 0, revision: cachedContextRevision });
    case 'plan': {
      const p = payload as WorkerRequestMap['plan'];
      return ok(planMission(p.mission, resolveMissionOptions(p)));
    }
    case 'compileKmz': {
      const p = payload as WorkerRequestMap['compileKmz'];
      const res = compileMissionToKmz(p.mission, resolveMissionOptions(p));
      const b = res.kmzBytes;
      const dedicated = b.byteOffset === 0 && b.byteLength === b.buffer.byteLength ? b : new Uint8Array(b);
      return ok(dedicated === b ? res : { ...res, kmzBytes: dedicated }, [dedicated.buffer]);
    }
    case 'parseKmz':
      return ok(parseKmzToMission((payload as WorkerRequestMap['parseKmz']).kmzBuffer));
    case 'validate': {
      const p = payload as WorkerRequestMap['validate'];
      return ok(planMission(p.mission, resolveMissionOptions(p)).safety);
    }
    case 'validateDjiCompliance': {
      const p = payload as WorkerRequestMap['validateDjiCompliance'];
      return ok(validateDjiWpmlCompliance(p.kmzBuffer, p.options));
    }
    case 'computeFrustum': {
      const p = payload as WorkerRequestMap['computeFrustum'];
      return ok(computeCameraFrustum(p.origin, p.yawDeg, p.pitchDeg, p.camera, p.options));
    }
    case 'parseGeoTiff': {
      const p = payload as WorkerRequestMap['parseGeoTiff'];
      const grid = await parseGeoTiffDem(p.buffer, p.sourceName);
      return ok(grid, [grid.data.buffer]);
    }
    default:
      throw new Error(`Unknown worker method: ${String(method)}`);
  }
}
