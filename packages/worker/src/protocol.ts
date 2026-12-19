import type {
  CameraFrustum, CameraSpec, CompileKmzOptions, CompileKmzResult, CompiledWayline,
  ComputeFrustumOptions, DjiComplianceOptions, DjiComplianceReport, ElevationGrid,
  GeoPoint3D, Mission, NoFlyZone, ParseKmzResult, PlanMissionOptions, SafetyReport,
} from '@open-wayline/core';

export type WorkerMethod =
  | 'setContext' | 'plan' | 'compileKmz' | 'parseKmz'
  | 'validate' | 'validateDjiCompliance' | 'computeFrustum' | 'parseGeoTiff';

export interface WorkerContextPayload {
  elevationGrid?: ElevationGrid | null;
  noFlyZones?: NoFlyZone[];
  revision?: number;
}

export interface WorkerContextState {
  elevationGrid?: ElevationGrid;
  noFlyZones?: NoFlyZone[];
  revision: number;
}

export const createWorkerContextState = (): WorkerContextState => ({ revision: 0 });

type MissionPayload<O> = {
  mission: Mission;
  options?: O;
  useCachedContext?: boolean;
  contextUpdate?: WorkerContextPayload;
};

export interface WorkerRequestMap {
  setContext: WorkerContextPayload;
  plan: MissionPayload<PlanMissionOptions>;
  compileKmz: MissionPayload<CompileKmzOptions>;
  parseKmz: { kmzBuffer: ArrayBuffer };
  validate: MissionPayload<PlanMissionOptions>;
  validateDjiCompliance: { kmzBuffer: ArrayBuffer; options?: DjiComplianceOptions };
  computeFrustum: { origin: GeoPoint3D; yawDeg: number; pitchDeg: number; camera: CameraSpec; options?: ComputeFrustumOptions };
  parseGeoTiff: { buffer: ArrayBuffer; sourceName?: string };
}

export interface WorkerResultMap {
  setContext: { cachedDem: boolean; cachedNfzCount: number; revision: number };
  plan: CompiledWayline;
  compileKmz: CompileKmzResult;
  parseKmz: ParseKmzResult;
  validate: SafetyReport;
  validateDjiCompliance: DjiComplianceReport;
  computeFrustum: CameraFrustum;
  parseGeoTiff: ElevationGrid;
}

export type WorkerRequest<M extends WorkerMethod = WorkerMethod> = { id: number; method: M; payload: WorkerRequestMap[M] };
export type WorkerResponse<M extends WorkerMethod = WorkerMethod> =
  | { id: number; ok: true; result: WorkerResultMap[M] }
  | { id: number; ok: false; error: string };

export class WorkerCancelledError extends Error {
  constructor(readonly requestId: number, readonly channel: string) {
    super(`Worker request #${requestId} superseded on channel "${channel}"`);
    this.name = 'WorkerCancelledError';
  }
}

export const isWorkerCancelledError = (err: unknown): err is WorkerCancelledError =>
  err instanceof WorkerCancelledError;
