import type {
  WorkerMethod,
  WorkerRequestMap,
  WorkerResultMap,
} from './protocol.js';

export {
  WaylineWorkerClient,
  type RequestCallOptions,
  type WaylineWorkerClientOptions,
} from './client.js';
export {
  WorkerCancelledError,
  isWorkerCancelledError,
  type WorkerContextPayload,
  type WorkerMethod,
  type WorkerRequest,
  type WorkerRequestMap,
  type WorkerResponse,
  type WorkerResultMap,
} from './protocol.js';
export {
  ELEV_SAMPLE_STRIDE,
  PACKED_ELEVATION_PROFILE_SYMBOL,
  decodePackedElevationProfile,
  isPackedCompileKmzEnvelope,
  isPackedCompiledWaylineEnvelope,
  packCompileKmzResultToSoA,
  packCompiledWaylineToSoA,
  unpackCompileKmzResultFromSoA,
  unpackCompiledWaylineFromSoA,
  type PackedCompileKmzEnvelope,
  type PackedCompiledWaylineEnvelope,
  type PackedFlightStatsMeta,
} from './soaCodec.js';

export async function executeWorkerTask<M extends WorkerMethod>(
  method: M,
  payload: WorkerRequestMap[M],
): Promise<{ result: WorkerResultMap[M]; transferables: Transferable[] }> {
  const { executeWorkerTask: run } = await import('./executor.js');
  return run(method, payload);
}
