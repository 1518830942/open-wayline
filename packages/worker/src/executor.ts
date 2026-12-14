import {
  compileMissionToKmz,
  computeCameraFrustum,
  parseGeoTiffDem,
  parseKmzToMission,
  planMission,
  validateDjiWpmlCompliance,
  type CompileKmzOptions,
  type ElevationGrid,
  type NoFlyZone,
  type PlanMissionOptions,
} from '@open-wayline/core';
import type {
  WorkerMethod,
  WorkerRequestMap,
  WorkerResultMap,
} from './protocol.js';

let cachedElevationGrid: ElevationGrid | undefined;
let cachedNoFlyZones: NoFlyZone[] | undefined;
let cachedContextRevision = 0;

function applyContextUpdate(p: WorkerRequestMap['setContext']): void {
  if (typeof p.revision === 'number') {
    if (p.revision >= cachedContextRevision) {
      cachedContextRevision = p.revision;
      if ('elevationGrid' in p) {
        cachedElevationGrid = p.elevationGrid ?? undefined;
      }
      if ('noFlyZones' in p) {
        cachedNoFlyZones = p.noFlyZones;
      }
    }
  } else {
    cachedContextRevision += 1;
    if ('elevationGrid' in p) {
      cachedElevationGrid = p.elevationGrid ?? undefined;
    }
    if ('noFlyZones' in p) {
      cachedNoFlyZones = p.noFlyZones;
    }
  }
}

function resolvePlanOptions<T extends PlanMissionOptions | CompileKmzOptions>(
  options: T | undefined,
  useCachedContext?: boolean,
): T | undefined {
  if (!useCachedContext) return options;
  const dem =
    options?.elevationGrid !== undefined ? options.elevationGrid : cachedElevationGrid;
  const nfzs =
    options?.noFlyZones !== undefined ? options.noFlyZones : cachedNoFlyZones;
  if (dem === undefined && nfzs === undefined && !options) return undefined;
  return {
    ...(options ?? {}),
    ...(dem !== undefined ? { elevationGrid: dem } : {}),
    ...(nfzs !== undefined ? { noFlyZones: nfzs } : {}),
  } as T;
}

export async function executeWorkerTask<M extends WorkerMethod>(
  method: M,
  payload: WorkerRequestMap[M],
): Promise<{ result: WorkerResultMap[M]; transferables: Transferable[] }> {
  switch (method) {
    case 'setContext': {
      const p = payload as WorkerRequestMap['setContext'];
      applyContextUpdate(p);
      return {
        result: {
          cachedDem: Boolean(cachedElevationGrid),
          cachedNfzCount: cachedNoFlyZones?.length ?? 0,
          revision: cachedContextRevision,
        } as WorkerResultMap[M],
        transferables: [],
      };
    }
    case 'plan': {
      const p = payload as WorkerRequestMap['plan'];
      if (p.contextUpdate) {
        applyContextUpdate(p.contextUpdate);
      }
      const compiled = planMission(
        p.mission,
        resolvePlanOptions(p.options, p.useCachedContext),
      );
      return { result: compiled as WorkerResultMap[M], transferables: [] };
    }
    case 'compileKmz': {
      const p = payload as WorkerRequestMap['compileKmz'];
      if (p.contextUpdate) {
        applyContextUpdate(p.contextUpdate);
      }
      const res = compileMissionToKmz(
        p.mission,
        resolvePlanOptions(p.options, p.useCachedContext),
      );
      // Reuse underlying buffer directly when exact-sized; otherwise copy into dedicated ArrayBuffer
      const bytes = res.kmzBytes;
      const dedicated =
        bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
          ? bytes
          : new Uint8Array(bytes);
      const out = dedicated === bytes ? res : { ...res, kmzBytes: dedicated };
      return {
        result: out as WorkerResultMap[M],
        transferables: [dedicated.buffer],
      };
    }
    case 'parseKmz': {
      const p = payload as WorkerRequestMap['parseKmz'];
      const parsed = parseKmzToMission(p.kmzBuffer);
      return { result: parsed as WorkerResultMap[M], transferables: [] };
    }
    case 'validate': {
      const p = payload as WorkerRequestMap['validate'];
      if (p.contextUpdate) {
        applyContextUpdate(p.contextUpdate);
      }
      const compiled = planMission(
        p.mission,
        resolvePlanOptions(p.options, p.useCachedContext),
      );
      return { result: compiled.safety as WorkerResultMap[M], transferables: [] };
    }
    case 'validateDjiCompliance': {
      const p = payload as WorkerRequestMap['validateDjiCompliance'];
      const report = validateDjiWpmlCompliance(p.kmzBuffer, p.options);
      return { result: report as WorkerResultMap[M], transferables: [] };
    }
    case 'computeFrustum': {
      const p = payload as WorkerRequestMap['computeFrustum'];
      const frustum = computeCameraFrustum(
        p.origin,
        p.yawDeg,
        p.pitchDeg,
        p.camera,
        p.options,
      );
      return { result: frustum as WorkerResultMap[M], transferables: [] };
    }
    case 'parseGeoTiff': {
      const p = payload as WorkerRequestMap['parseGeoTiff'];
      const grid = await parseGeoTiffDem(p.buffer, p.sourceName);
      return {
        result: grid as WorkerResultMap[M],
        transferables: [grid.data.buffer],
      };
    }
    default:
      throw new Error(`Unknown worker method: ${String(method)}`);
  }
}
