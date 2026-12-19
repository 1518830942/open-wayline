import { toRaw } from 'vue';
import type {
  GeoPoint2D, GeoPoint3D, InspectVolume, Mission, NoFlyZone,
  SegmentActionTrigger, SurfaceSamplePoint, Waypoint, WaypointAction,
} from '@open-wayline/core';

function mapRaw<T, R>(list: readonly T[], fn: (item: T) => R): R[] {
  const raw = toRaw(list);
  const out = new Array<R>(raw.length);
  for (let i = 0; i < raw.length; i += 1) out[i] = fn(raw[i]!);
  return out;
}

const clonePt2 = (p: GeoPoint2D): GeoPoint2D => { const r = toRaw(p); return { lng: r.lng, lat: r.lat }; };
const clonePt3 = (p: GeoPoint3D): GeoPoint3D => { const r = toRaw(p); return { lng: r.lng, lat: r.lat, alt: r.alt }; };

function clonePlainValue(value: unknown, depth = 0, seen = new WeakSet<object>()): unknown {
  if (value === null || typeof value !== 'object') return value;
  const raw = toRaw(value);
  if (ArrayBuffer.isView(raw)) return raw;
  if (raw instanceof Date) return new Date(raw.getTime());
  if (depth >= 16 || seen.has(raw)) return undefined;
  seen.add(raw);
  if (Array.isArray(raw)) return mapRaw(raw, (item) => clonePlainValue(item, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) out[k] = clonePlainValue(v, depth + 1, seen);
  return out;
}

export const cloneInspectVolumeFast = (vol: InspectVolume): InspectVolume => {
  const rv = toRaw(vol);
  return { ...rv, footprint: mapRaw(rv.footprint, clonePt2) };
};
export const cloneNfzFast = (zone: NoFlyZone): NoFlyZone => {
  const rz = toRaw(zone);
  return { ...rz, polygon: mapRaw(rz.polygon, clonePt2) };
};
export const cloneNfzListFast = (list: readonly NoFlyZone[]): NoFlyZone[] => mapRaw(list, cloneNfzFast);

const cloneActionFast = (a: WaypointAction): WaypointAction => {
  const ra = toRaw(a);
  return { ...ra, ...(ra.targetPoint ? { targetPoint: clonePt3(ra.targetPoint) } : {}) };
};

function cloneWaypointFast(wp: Waypoint): Waypoint {
  const rw = toRaw(wp);
  const actions = Array.isArray(rw.actions) ? mapRaw<WaypointAction, WaypointAction>(rw.actions, cloneActionFast) : [];
  return { ...rw, actions, ...(rw.poiPoint ? { poiPoint: clonePt3(rw.poiPoint) } : {}) };
}

/** Fast V8 monomorphic deep cloner & Vue Proxy unwrapper (zero JSON.stringify/parse). */
export function cloneMissionFast(input: Mission): Mission {
  const m = toRaw(input);
  const cfg = toRaw(m.config);
  const out: Mission = {
    ...m,
    config: { ...cfg, ...(cfg.takeoffPoint ? { takeoffPoint: clonePt3(cfg.takeoffPoint) } : {}) },
    waypoints: mapRaw(m.waypoints, cloneWaypointFast),
  };

  if (m.areaParams) { const ap = toRaw(m.areaParams); out.areaParams = { ...ap, polygon: mapRaw(ap.polygon, clonePt2) }; }
  if (m.stripParams) { const sp = toRaw(m.stripParams); out.stripParams = { ...sp, polyline: mapRaw(sp.polyline, clonePt2) }; }
  if (m.facadeParams) { const fp = toRaw(m.facadeParams); out.facadeParams = { ...fp, baseline: mapRaw(fp.baseline, clonePt2) }; }
  if (m.solidParams) {
    const sop = toRaw(m.solidParams);
    out.solidParams = { ...sop, center: clonePt2(sop.center), ...(sop.footprint ? { footprint: mapRaw(sop.footprint, clonePt2) } : {}) };
  }
  if (m.surfaceInspectParams) {
    const sip = toRaw(m.surfaceInspectParams);
    out.surfaceInspectParams = {
      ...sip,
      volumes: mapRaw(sip.volumes, cloneInspectVolumeFast),
      ...(sip.samplePoints
        ? {
            samplePoints: mapRaw<SurfaceSamplePoint, SurfaceSamplePoint>(sip.samplePoints, (s) => {
              const rs = toRaw(s);
              const n = toRaw(rs.normal);
              return { ...rs, position: clonePt3(rs.position), normal: { east: n.east, north: n.north, up: n.up } };
            }),
          }
        : {}),
    };
  }
  if (m.patrolParams) {
    const pp = toRaw(m.patrolParams);
    out.patrolParams = { ...pp, route: mapRaw(pp.route, clonePt2), polygon: mapRaw(pp.polygon, clonePt2), targetTypes: [...toRaw(pp.targetTypes)] };
  }
  if (m.actionTriggers) {
    out.actionTriggers = mapRaw<SegmentActionTrigger, SegmentActionTrigger>(m.actionTriggers, (t) => {
      const rt = toRaw(t);
      return { ...rt, action: cloneActionFast(rt.action) };
    });
  }
  if (m.noFlyZones) out.noFlyZones = cloneNfzListFast(m.noFlyZones);
  if (m.metadata) out.metadata = clonePlainValue(m.metadata, 0) as Record<string, unknown>;
  return out;
}
