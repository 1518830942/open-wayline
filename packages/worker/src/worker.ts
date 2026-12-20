import {
  compileMissionToKmz,
  computeCameraFrustum,
  parseGeoTiffDem,
  parseKmzToMission,
  planMission,
  validateDjiWpmlCompliance,
} from '@open-wayline/core';
import type {
  WorkerMethod,
  WorkerRequest,
  WorkerRequestMap,
  WorkerResponse,
  WorkerResultMap,
} from './protocol.js';

export async function executeWorkerTask<M extends WorkerMethod>(
  method: M,
  payload: WorkerRequestMap[M],
): Promise<{ result: WorkerResultMap[M]; transferables: Transferable[] }> {
  switch (method) {
    case 'plan': {
      const p = payload as WorkerRequestMap['plan'];
      const compiled = planMission(p.mission, p.options);
      return { result: compiled as WorkerResultMap[M], transferables: [] };
    }
    case 'compileKmz': {
      const p = payload as WorkerRequestMap['compileKmz'];
      const res = compileMissionToKmz(p.mission, p.options);
      // Ensure a dedicated cleanly-sized ArrayBuffer for zero-copy transfer
      const copy = new Uint8Array(res.kmzBytes.byteLength);
      copy.set(res.kmzBytes);
      const out = { ...res, kmzBytes: copy };
      return {
        result: out as WorkerResultMap[M],
        transferables: [copy.buffer],
      };
    }
    case 'parseKmz': {
      const p = payload as WorkerRequestMap['parseKmz'];
      const parsed = parseKmzToMission(p.kmzBuffer);
      return { result: parsed as WorkerResultMap[M], transferables: [] };
    }
    case 'validate': {
      const p = payload as WorkerRequestMap['validate'];
      const compiled = planMission(p.mission, p.options);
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

// Register DedicatedWorkerGlobalScope listener when running inside a Web Worker
const workerScope = globalThis as unknown as {
  onmessage?: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage?: (message: WorkerResponse, transfer?: Transferable[]) => void;
  document?: unknown;
};

if (
  typeof workerScope.postMessage === 'function' &&
  typeof workerScope.document === 'undefined'
) {
  workerScope.onmessage = async (event: MessageEvent<WorkerRequest>) => {
    const req = event.data;
    if (!req || typeof req.id !== 'number') return;
    try {
      const { result, transferables } = await executeWorkerTask(
        req.method,
        req.payload,
      );
      const response: WorkerResponse = {
        id: req.id,
        ok: true,
        result,
      };
      workerScope.postMessage!(response, transferables);
    } catch (err) {
      const response: WorkerResponse = {
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      workerScope.postMessage!(response);
    }
  };
}
