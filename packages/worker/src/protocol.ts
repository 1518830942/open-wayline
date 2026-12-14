import type {
  CameraFrustum,
  CameraSpec,
  CompileKmzOptions,
  CompileKmzResult,
  CompiledWayline,
  ComputeFrustumOptions,
  DjiComplianceOptions,
  DjiComplianceReport,
  ElevationGrid,
  GeoPoint3D,
  Mission,
  NoFlyZone,
  ParseKmzResult,
  PlanMissionOptions,
  SafetyReport,
} from '@open-wayline/core';

export type WorkerMethod =
  | 'setContext'
  | 'plan'
  | 'compileKmz'
  | 'parseKmz'
  | 'validate'
  | 'validateDjiCompliance'
  | 'computeFrustum'
  | 'parseGeoTiff';

export interface WorkerContextPayload {
  elevationGrid?: ElevationGrid | null;
  noFlyZones?: NoFlyZone[];
  revision?: number;
}

export interface WorkerRequestMap {
  setContext: WorkerContextPayload;
  plan: {
    mission: Mission;
    options?: PlanMissionOptions;
    useCachedContext?: boolean;
    contextUpdate?: WorkerContextPayload;
  };
  compileKmz: {
    mission: Mission;
    options?: CompileKmzOptions;
    useCachedContext?: boolean;
    contextUpdate?: WorkerContextPayload;
  };
  parseKmz: { kmzBuffer: ArrayBuffer };
  validate: {
    mission: Mission;
    options?: PlanMissionOptions;
    useCachedContext?: boolean;
    contextUpdate?: WorkerContextPayload;
  };
  validateDjiCompliance: {
    kmzBuffer: ArrayBuffer;
    options?: DjiComplianceOptions;
  };
  computeFrustum: {
    origin: GeoPoint3D;
    yawDeg: number;
    pitchDeg: number;
    camera: CameraSpec;
    options?: ComputeFrustumOptions;
  };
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

export type WorkerRequest<M extends WorkerMethod = WorkerMethod> = {
  id: number;
  method: M;
  payload: WorkerRequestMap[M];
};

export type WorkerResponse<M extends WorkerMethod = WorkerMethod> =
  | {
      id: number;
      ok: true;
      result: WorkerResultMap[M];
    }
  | {
      id: number;
      ok: false;
      error: string;
    };

export class WorkerCancelledError extends Error {
  readonly requestId: number;
  readonly channel: string;

  constructor(requestId: number, channel: string) {
    super(`Worker request #${requestId} superseded on channel "${channel}"`);
    this.name = 'WorkerCancelledError';
    this.requestId = requestId;
    this.channel = channel;
  }
}

export function isWorkerCancelledError(err: unknown): err is WorkerCancelledError {
  return err instanceof WorkerCancelledError;
}
