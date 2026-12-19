import { executeWorkerTask } from './executor.js';
import type { WorkerRequest, WorkerResponse, WorkerResultMap } from './protocol.js';
import { packCompileKmzResultToSoA, packCompiledWaylineToSoA } from './soaCodec.js';

export { executeWorkerTask };

// Register DedicatedWorkerGlobalScope listener when running inside a Web Worker
const workerScope = globalThis as unknown as {
  onmessage?: ((event: MessageEvent<WorkerRequest>) => void) | null;
  postMessage?: (message: unknown, transfer?: Transferable[]) => void;
  document?: unknown;
};

if (typeof workerScope.postMessage === 'function' && typeof workerScope.document === 'undefined') {
  workerScope.onmessage = async (event: MessageEvent<WorkerRequest>) => {
    const req = event.data;
    if (!req || typeof req.id !== 'number') return;
    try {
      const { result, transferables } = await executeWorkerTask(req.method, req.payload);
      let wireResult: unknown = result;
      let wireTransfer = transferables;
      if (req.method === 'plan') {
        const packed = packCompiledWaylineToSoA(result as WorkerResultMap['plan']);
        wireResult = packed.envelope;
        wireTransfer = [packed.slabBuffer];
      } else if (req.method === 'compileKmz') {
        const packed = packCompileKmzResultToSoA(result as WorkerResultMap['compileKmz']);
        wireResult = packed.envelope;
        wireTransfer = packed.transferables;
      }
      workerScope.postMessage!({ id: req.id, ok: true, result: wireResult } as WorkerResponse, wireTransfer);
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
