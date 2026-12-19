import {
  compileMissionToKmz, computeCameraFrustum, parseGeoTiffDem, parseKmzToMission,
  planMission, validateDjiWpmlCompliance,
  type CompileKmzOptions, type PlanMissionOptions,
} from '@open-wayline/core';
import {
  createWorkerContextState,
  type WorkerContextState, type WorkerMethod, type WorkerRequestMap, type WorkerResultMap,
} from './protocol.js';

export { createWorkerContextState, type WorkerContextState };

const defaultContextState: WorkerContextState = createWorkerContextState();

function applyContextUpdate(p: WorkerRequestMap['setContext'], state: WorkerContextState): void {
  if (typeof p.revision === 'number') {
    if (!Number.isFinite(p.revision) || !(p.revision >= state.revision)) return;
    state.revision = p.revision;
  } else {
    state.revision += 1;
  }
  if ('elevationGrid' in p) state.elevationGrid = p.elevationGrid ?? undefined;
  if ('noFlyZones' in p) state.noFlyZones = p.noFlyZones;
}

function resolveMissionOptions<T extends PlanMissionOptions | CompileKmzOptions>(
  p: { options?: T; useCachedContext?: boolean; contextUpdate?: WorkerRequestMap['setContext'] },
  state: WorkerContextState,
): T | undefined {
  if (p.contextUpdate) applyContextUpdate(p.contextUpdate, state);
  if (!p.useCachedContext) return p.options;
  const dem = p.options?.elevationGrid !== undefined ? p.options.elevationGrid : state.elevationGrid;
  const nfzs = p.options?.noFlyZones !== undefined ? p.options.noFlyZones : state.noFlyZones;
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
  contextState: WorkerContextState = defaultContextState,
): Promise<{ result: WorkerResultMap[M]; transferables: Transferable[] }> {
  const ok = (result: unknown, transferables: Transferable[] = []) => ({
    result: result as WorkerResultMap[M], transferables,
  });

  switch (method) {
    case 'setContext':
      applyContextUpdate(payload as WorkerRequestMap['setContext'], contextState);
      return ok({
        cachedDem: Boolean(contextState.elevationGrid),
        cachedNfzCount: contextState.noFlyZones?.length ?? 0,
        revision: contextState.revision,
      });
    case 'plan': {
      const p = payload as WorkerRequestMap['plan'];
      return ok(planMission(p.mission, resolveMissionOptions(p, contextState)));
    }
    case 'compileKmz': {
      const p = payload as WorkerRequestMap['compileKmz'];
      const res = compileMissionToKmz(p.mission, resolveMissionOptions(p, contextState));
      const b = res.kmzBytes;
      const dedicated = b.buffer instanceof ArrayBuffer && b.byteOffset === 0 && b.byteLength === b.buffer.byteLength
        ? b
        : new Uint8Array(b);
      return ok(dedicated === b ? res : { ...res, kmzBytes: dedicated }, [dedicated.buffer]);
    }
    case 'parseKmz':
      return ok(parseKmzToMission((payload as WorkerRequestMap['parseKmz']).kmzBuffer));
    case 'validate': {
      const p = payload as WorkerRequestMap['validate'];
      return ok(planMission(p.mission, resolveMissionOptions(p, contextState)).safety);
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
      const d = grid.data;
      const dedicated = d.buffer instanceof ArrayBuffer && d.byteOffset === 0 && d.byteLength === d.buffer.byteLength
        ? d
        : new Float32Array(d);
      return ok(dedicated === d ? grid : { ...grid, data: dedicated }, [dedicated.buffer]);
    }
    default:
      throw new Error(`Unknown worker method: ${String(method)}`);
  }
}
