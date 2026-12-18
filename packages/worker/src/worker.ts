import { executeWorkerTask } from './executor.js';
import type { WorkerRequest, WorkerResponse } from './protocol.js';
import {
  packCompileKmzResultToSoA,
  packCompiledWaylineToSoA,
} from './soaCodec.js';

export { executeWorkerTask };

// Register DedicatedWorkerGlobalScope listener when running inside a Web Worker
const workerScope = globalThis as unknown as {
  onmessage?: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage?: (message: unknown, transfer?: Transferable[]) => void;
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
      if (req.method === 'plan') {
        const packed = packCompiledWaylineToSoA(
          result as Awaited<ReturnType<typeof executeWorkerTask<'plan'>>>['result'],
        );
        workerScope.postMessage!(
          {
            id: req.id,
            ok: true,
            result: packed.envelope,
          },
          [packed.slabBuffer],
        );
        return;
      }
      if (req.method === 'compileKmz') {
        const packedKmz = packCompileKmzResultToSoA(
          result as Awaited<ReturnType<typeof executeWorkerTask<'compileKmz'>>>['result'],
        );
        workerScope.postMessage!(
          {
            id: req.id,
            ok: true,
            result: packedKmz.envelope,
          },
          packedKmz.transferables,
        );
        return;
      }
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
