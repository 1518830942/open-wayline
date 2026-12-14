import { executeWorkerTask } from './executor.js';
import type { WorkerRequest, WorkerResponse } from './protocol.js';

export { executeWorkerTask };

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
