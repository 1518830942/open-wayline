<script lang="ts">
export function syncInputValue(ev: Event, committed: number | ''): void {
  const el = ev.target as HTMLInputElement | null;
  if (!el) return;
  const display = committed === '' ? '' : String(committed);
  if (el.value !== display || el.validity?.badInput) el.value = display;
}

export function parseValidNumber(
  ev: Event, min: number, max: number, step: number | 'any' = 'any',
): number | null {
  const raw = (ev.target as HTMLInputElement).value.trim();
  if (raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || num > max) return null;
  if (step === 1 && !Number.isInteger(num)) return null;
  return num || 0;
}
</script>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import {
  computeGsdCm, type HeightMode, type PatrolTargetType,
  type WaypointAction, type WaypointActionType, type WaypointTurnMode,
} from '@open-wayline/core';
import { messages } from '../i18n';
import {
  activeDrone, addWaypointAction, applyAreaAltitudeM, applyDemoGeometryForActiveMode, applyGsdToAreaAltitude,
  canRedo, canUndo, commitUndoSnapshot, deleteWaypoint, droneCatalog, endCoalescedUndo,
  ensureNonBlankMissionName, getSceneController, interactionTool, loadCampusSample, mission,
  recordCoalescedEdit, recordDiscreteEdit, redoMission, removeWaypointAction, reorderWaypoint,
  rightDrawerOpen, scheduleCompile, selectWaypoint, selectedWaypointIndex, setTool,
  switchMissionMode, targetAllCampusVolumes, toggleDrawingTool, undoMission,
  updateWaypointAction, updateWaypointAt,
} from '../store/studioStore';
import { getWaypointVisualAlt } from '../cesium/sceneController';
import AppIcon from './AppIcon.vue';
import FieldRow, {
  type ActionsField, type FieldDescriptor, type NumberField,
  type RangeField, type SelectField, type ToggleField,
} from './FieldRow.vue';

const newActionType = ref<WaypointActionType>('takePhoto');
const wpListRef = ref<HTMLElement | null>(null);
const wpListScrollTop = ref(0);

const WP_ROW_H = 32, WP_GAP = 4, WP_STEP = 36, WP_VIEW_H = 185, WP_OVERSCAN = 4;
const HEIGHT_MODES: HeightMode[] = ['relativeToStartPoint', 'EGM96', 'WGS84', 'aboveGroundLevel', 'realTimeFollowSurface'];
const ACTION_TYPES: WaypointActionType[] = [
  'takePhoto', 'orientedShoot', 'gimbalRotate', 'zoom', 'startRecord', 'stopRecord', 'hover', 'rotateYaw', 'panoShot',
];
const PATROL_TARGETS: PatrolTargetType[] = ['person', 'vehicle', 'boat', 'fire', 'smoke', 'custom'];
const TURN_MODES: WaypointTurnMode[] = [
  'toPointAndStopWithDiscontinuityCurvature',
  'toPointAndStopWithContinuityCurvature',
  'toPointAndPassWithContinuityCurvature',
  'coordinateTurn',
];
const PANO_MODES = ['panoShot_360', 'panoShot_180', 'panoShot_wide'] as const;

type ActionNumKey = 'gimbalPitchDeg' | 'aircraftHeadingDeg' | 'zoomRatio' | 'hoverTimeSec';
type RightMsg = typeof messages.value.right;

const ACTION_NUM_FIELDS: Partial<
  Record<WaypointActionType, ReadonlyArray<{ field: ActionNumKey; labelKey: keyof RightMsg; min: number; max: number; def: number }>>
> = {
  gimbalRotate: [{ field: 'gimbalPitchDeg', labelKey: 'actionParamPitch', min: -90, max: 35, def: -45 }],
  orientedShoot: [
    { field: 'gimbalPitchDeg', labelKey: 'actionParamPitch', min: -90, max: 35, def: -20 },
    { field: 'aircraftHeadingDeg', labelKey: 'actionParamYaw', min: -180, max: 360, def: 0 },
  ],
  zoom: [{ field: 'zoomRatio', labelKey: 'actionParamZoom', min: 1, max: 56, def: 2 }],
  hover: [{ field: 'hoverTimeSec', labelKey: 'actionParamHover', min: 1, max: 300, def: 3 }],
  rotateYaw: [{ field: 'aircraftHeadingDeg', labelKey: 'actionParamYaw', min: -180, max: 360, def: 90 }],
};

watch(() => mission.value.id, () => {
  wpListScrollTop.value = 0;
  if (wpListRef.value) wpListRef.value.scrollTop = 0;
});

watch(() => mission.value.waypoints.length, (len) => {
  const maxScroll = Math.max(0, len * WP_STEP - WP_VIEW_H);
  if (wpListScrollTop.value > maxScroll) {
    wpListScrollTop.value = maxScroll;
    if (wpListRef.value) wpListRef.value.scrollTop = maxScroll;
  }
});

watch(selectedWaypointIndex, (idx) => {
  if (idx === null || mission.value.type !== 'waypoint') return;
  void nextTick(() => {
    const el = wpListRef.value;
    if (!el) return;
    const top = idx * WP_STEP, bottom = top + WP_ROW_H;
    const viewH = el.clientHeight > 0 ? el.clientHeight : WP_VIEW_H;
    if (top < el.scrollTop) el.scrollTop = wpListScrollTop.value = top;
    else if (bottom > el.scrollTop + viewH) el.scrollTop = wpListScrollTop.value = Math.max(0, bottom - viewH);
  });
});

const virtualWpWindow = computed(() => {
  const list = mission.value.waypoints, total = list.length;
  const start = Math.max(0, Math.floor(wpListScrollTop.value / WP_STEP) - WP_OVERSCAN);
  const end = Math.min(total, start + Math.ceil(WP_VIEW_H / WP_STEP) + WP_OVERSCAN * 2);
  const items = new Array<{ wp: (typeof list)[number]; idx: number }>(Math.max(0, end - start));
  for (let i = start; i < end; i += 1) items[i - start] = { wp: list[i]!, idx: i };
  return { total, totalHeightPx: total > 0 ? total * WP_STEP - WP_GAP : 0, paddingTopPx: start * WP_STEP, items };
});

const effectiveAreaGsdCm = computed(() =>
  mission.value.areaParams ? computeGsdCm(mission.value.areaParams.altitudeM, activeDrone.value.camera, 1) : 2.7,
);

const selectedWp = computed(() =>
  selectedWaypointIndex.value !== null ? (mission.value.waypoints[selectedWaypointIndex.value] ?? null) : null,
);

type WpNumField = 'alt' | 'speedMs' | 'headingDeg' | 'gimbalPitchDeg';

const toNumDisplay = (v: unknown): number | '' =>
  v == null || !Number.isFinite(Number(v)) ? '' : Number(v);

const bindNum = <T extends object, K extends keyof T>(
  obj: T, key: K, label: string, min: number, max: number, undoKey: string, step: number | 'any' = 'any',
): NumberField => {
  const commit = (ev: Event) => {
    endCoalescedUndo();
    syncInputValue(ev, toNumDisplay(obj[key]));
  };
  return {
    kind: 'number', id: undoKey, label, value: toNumDisplay(obj[key]), min, max, step,
    onInput: (ev) => {
      const num = parseValidNumber(ev, min, max, step);
      if (num === null) return;
      (obj as Record<keyof T, unknown>)[key] = num;
      recordCoalescedEdit(undoKey);
    },
    onChange: commit,
    onBlur: commit,
  };
};

const bindRange = <T extends object, K extends keyof T>(
  obj: T, key: K, label: string, min: number, max: number, undoKey: string,
): RangeField => ({
  kind: 'range', id: undoKey, label, value: Number(obj[key]), displayValue: `${obj[key]} m`, min, max,
  onInput: (v) => { (obj as Record<keyof T, unknown>)[key] = v; recordCoalescedEdit(undoKey); },
  onChange: endCoalescedUndo,
});

const bindSelect = <T extends object, K extends keyof T>(
  obj: T, key: K, label: string, options: ReadonlyArray<{ value: string; label: string }>,
  opts?: { id?: string; testId?: string; onAfterChange?: () => void },
): SelectField => ({
  kind: 'select', id: opts?.id ?? String(key), label, value: String(obj[key]), options, testId: opts?.testId,
  onChange: (val) => {
    (obj as Record<keyof T, unknown>)[key] = val;
    if (opts?.onAfterChange) opts.onAfterChange();
    else recordDiscreteEdit(true);
  },
});

const bindToggle = <T extends object, K extends keyof T>(
  obj: T, key: K, label: string, testId?: string,
): ToggleField => ({
  kind: 'toggle', id: `tog.${String(key)}`, label, checked: Boolean(obj[key]), testId,
  onToggle: () => {
    commitUndoSnapshot();
    (obj as Record<keyof T, unknown>)[key] = !obj[key];
    scheduleCompile(true);
  },
});

const pair = (id: string, left: NumberField | SelectField, right: NumberField | SelectField): FieldDescriptor => ({
  kind: 'pair', id, left, right,
});

const actRow = (id: string, buttons: ActionsField['buttons']): ActionsField => ({ kind: 'actions', id, buttons });

function toggleSimpleMapTool(tool: 'addWaypoint' | 'pickCenter'): void {
  if (interactionTool.value === tool) { setTool('select'); return; }
  setTool(tool);
  if (window.innerWidth <= 900) rightDrawerOpen.value = false;
}

function toggleObliqueMode(): void {
  if (mission.value.type === 'mapping2d') switchMissionMode('mapping3d');
  else if (mission.value.type === 'mapping3d') switchMissionMode('mapping2d');
}

function togglePatrolTarget(target: PatrolTargetType): void {
  const pp = mission.value.patrolParams;
  if (!pp) return;
  commitUndoSnapshot();
  pp.targetTypes = pp.targetTypes.includes(target)
    ? pp.targetTypes.filter((t) => t !== target)
    : [...pp.targetTypes, target];
  scheduleCompile();
}

function flyToWaypoint(index: number): void {
  const wp = mission.value.waypoints[index];
  if (!wp) return;
  selectWaypoint(index);
  getSceneController()?.flyToPoint(
    { lng: wp.lng, lat: wp.lat, alt: getWaypointVisualAlt(wp, mission.value.config.heightMode) },
    95,
  );
}

function onMissionNameBlur(): void { ensureNonBlankMissionName(); endCoalescedUndo(); }

function clearWaypoints(): void {
  if (interactionTool.value !== 'select') setTool('select');
  if (mission.value.waypoints.length === 0) return;
  commitUndoSnapshot();
  mission.value.waypoints = [];
  selectedWaypointIndex.value = null;
  scheduleCompile(true);
}

function onPatrolModeChange(): void {
  if (interactionTool.value === 'drawPolygon' || interactionTool.value === 'drawPolyline') setTool('select');
  recordDiscreteEdit(true);
}

function getCommittedWpNum(idx: number, field: WpNumField): number | '' {
  const wp = mission.value.waypoints[idx];
  if (!wp) return '';
  if (field === 'alt') return toNumDisplay(wp.alt);
  if (field === 'speedMs') return toNumDisplay(wp.speedMs ?? mission.value.config.globalSpeedMs);
  if (field === 'headingDeg') return toNumDisplay(wp.headingDeg ?? 0);
  return toNumDisplay(wp.gimbalPitchDeg ?? -25);
}

function onWpNumInput(idx: number, field: WpNumField, min: number, max: number, ev: Event): void {
  const val = parseValidNumber(ev, min, max);
  if (val !== null) updateWaypointAt(idx, { [field]: val }, false, { coalescedKey: `wp:${idx}:${field}` });
}

function onWpNumCommit(idx: number, field: WpNumField, ev: Event): void {
  endCoalescedUndo();
  syncInputValue(ev, getCommittedWpNum(idx, field));
}

function onActionNumInput(
  wpIdx: number, act: WaypointAction, field: ActionNumKey, min: number, max: number, ev: Event,
): void {
  const val = parseValidNumber(ev, min, max);
  if (val !== null) {
    updateWaypointAction(wpIdx, act.id, { [field]: val }, { coalescedKey: `act:${wpIdx}:${act.id}:${field}` });
  }
}

function onActionNumCommit(
  wpIdx: number, actionId: string, field: ActionNumKey, def: number, ev: Event,
): void {
  endCoalescedUndo();
  const liveAct = mission.value.waypoints[wpIdx]?.actions.find((a) => a.id === actionId);
  if (!liveAct) return;
  syncInputValue(ev, toNumDisplay(liveAct[field] ?? def));
}

const aircraftFields = computed<FieldDescriptor[]>(() => {
  const r = messages.value.right, m = mission.value;
  return [
    bindSelect(m, 'droneId', r.droneModel, droneCatalog.value.map((d) => ({ value: d.id, label: d.name })), { testId: 'select-drone-model' }),
    bindSelect(m.config, 'heightMode', r.heightMode, HEIGHT_MODES.map((hm) => ({ value: hm, label: r.heightModes[hm] })), { testId: 'select-height-mode' }),
    pair(
      'aircraft.spdAlt',
      bindNum(m.config, 'globalSpeedMs', r.globalSpeed, 1, 20, 'config.globalSpeedMs'),
      bindNum(m.config.takeoffPoint, 'alt', r.takeoffAlt, -100, 5000, 'config.takeoffAlt'),
    ),
  ];
});

const selectedWpFields = computed<FieldDescriptor[]>(() => {
  const idx = selectedWaypointIndex.value, wp = selectedWp.value;
  if (idx === null || !wp) return [];
  const r = messages.value.right;
  const wpF = (
    field: WpNumField,
    label: string, value: number, min: number, max: number, opts?: { required?: boolean; testId?: string },
  ): NumberField => {
    const commit = (ev: Event) => onWpNumCommit(idx, field, ev);
    return {
      kind: 'number', id: `wp.${field}`, label, value, min, max, required: opts?.required, testId: opts?.testId,
      onInput: (ev) => onWpNumInput(idx, field, min, max, ev), onChange: commit, onBlur: commit,
    };
  };
  return [
    pair(
      'wp.altSpd',
      wpF('alt', r.altitude, wp.alt, 2, 500, { required: true, testId: 'input-wp-alt' }),
      wpF('speedMs', r.speed, wp.speedMs ?? mission.value.config.globalSpeedMs, 1, 20, { required: true, testId: 'input-wp-speed' }),
    ),
    pair(
      'wp.hdgGim',
      wpF('headingDeg', r.heading, wp.headingDeg ?? 0, -180, 360),
      wpF('gimbalPitchDeg', r.gimbal, wp.gimbalPitchDeg ?? -25, -90, 35),
    ),
    {
      kind: 'select', id: 'wp.turnMode', label: r.turnMode, value: wp.turnMode ?? TURN_MODES[0]!, testId: 'select-turn-mode',
      options: TURN_MODES.map((tm) => ({ value: tm, label: r.turnModes[tm] ?? tm })),
      onChange: (val) => updateWaypointAt(idx, { turnMode: val as WaypointTurnMode }, true, { discrete: true }),
    },
  ];
});

const paramFields = computed<FieldDescriptor[]>(() => {
  const m = mission.value, r = messages.value.right, stopLbl = messages.value.left.stopDraw;
  const shootOpts = [{ value: 'distance', label: r.shootDistance }, { value: 'time', label: r.shootTime }];

  if ((m.type === 'mapping2d' || m.type === 'mapping3d') && m.areaParams) {
    const ap = m.areaParams, gsd = effectiveAreaGsdCm.value;
    const isPoly = interactionTool.value === 'drawPolygon';
    const fields: FieldDescriptor[] = [
      actRow('area.act', [
        { label: isPoly ? stopLbl : r.drawPolygon, active: isPoly, testId: 'btn-draw-polygon', onClick: () => toggleDrawingTool('drawPolygon') },
        { label: r.demoPolygon, onClick: applyDemoGeometryForActiveMode },
      ]),
      {
        kind: 'range', id: 'area.alt', label: r.globalAlt, value: ap.altitudeM, displayValue: `${ap.altitudeM} m`,
        min: 25, max: 280, step: 1, testId: 'slider-area-alt', onInput: applyAreaAltitudeM, onChange: endCoalescedUndo,
      },
      {
        kind: 'range', id: 'area.gsd', label: r.gsdTarget, value: Math.max(0.8, Math.min(8, Number(gsd.toFixed(1)))),
        displayValue: `${gsd.toFixed(1)} cm/px`, min: 0.8, max: 8, step: 0.1, readoutTestId: 'readout-area-gsd',
        onInput: applyGsdToAreaAltitude, onChange: endCoalescedUndo,
      },
      pair('area.ov', bindNum(ap, 'frontOverlapPct', r.frontOverlap, 30, 95, 'area.frontOverlapPct'), bindNum(ap, 'sideOverlapPct', r.sideOverlap, 30, 95, 'area.sideOverlapPct')),
      pair('area.ang', bindNum(ap, 'flightAngleDeg', r.shootAngle, 0, 359, 'area.flightAngleDeg'), bindNum(ap, 'marginM', r.margin, 0, 100, 'area.marginM')),
      { kind: 'divider', id: 'area.div' },
      bindSelect(ap, 'shootMode', r.shootMode, shootOpts, { id: 'area.shootMode', testId: 'select-area-shoot-mode' }),
      bindToggle(ap, 'hoverAtWaypoints', r.hoverAtWaypoints, 'toggle-area-hover'),
      { kind: 'toggle', id: 'area.oblique', label: r.oblique5Way, checked: m.type === 'mapping3d', testId: 'toggle-oblique-5way', onToggle: toggleObliqueMode },
    ];
    if (m.type === 'mapping3d') fields.push(bindNum(ap, 'obliqueGimbalPitchDeg', r.obliquePitch, -85, -20, 'area.obliqueGimbalPitchDeg'));
    fields.push(bindToggle(ap, 'elevationOptimize', r.elevationOptimize));
    return fields;
  }

  if (m.type === 'mappingStrip' && m.stripParams) {
    const sp = m.stripParams, isLine = interactionTool.value === 'drawPolyline';
    return [
      actRow('strip.act', [
        { label: isLine ? stopLbl : r.drawPolyline, active: isLine, testId: 'btn-draw-polyline', onClick: () => toggleDrawingTool('drawPolyline') },
        { label: r.demoCorridor, onClick: applyDemoGeometryForActiveMode },
      ]),
      bindRange(sp, 'altitudeM', r.globalAlt, 25, 260, 'strip.altitudeM'),
      pair('strip.ext', bindNum(sp, 'leftExtendM', r.leftWidth, 5, 300, 'strip.leftExtendM'), bindNum(sp, 'rightExtendM', r.rightWidth, 5, 300, 'strip.rightExtendM')),
      bindNum(sp, 'cuttingDistanceM', r.cuttingDistance, 0, 2000, 'strip.cuttingDistanceM'),
      pair('strip.ov', bindNum(sp, 'frontOverlapPct', r.frontOverlap, 40, 95, 'strip.frontOverlapPct'), bindNum(sp, 'sideOverlapPct', r.sideOverlap, 40, 95, 'strip.sideOverlapPct')),
      { kind: 'divider', id: 'strip.div' },
      bindSelect(sp, 'shootMode', r.shootMode, shootOpts, { id: 'strip.shootMode', testId: 'select-strip-shoot-mode' }),
      bindToggle(sp, 'hoverAtWaypoints', r.hoverAtWaypoints, 'toggle-strip-hover'),
    ];
  }

  if (m.type === 'facade' && m.facadeParams) {
    const fp = m.facadeParams, isLine = interactionTool.value === 'drawPolyline';
    const sideOpts = [{ value: 'right', label: r.sideRight }, { value: 'left', label: r.sideLeft }];
    const patOpts = [{ value: 'horizontal', label: r.patternHorizontal }, { value: 'vertical', label: r.patternVertical }];
    return [
      actRow('facade.act', [
        { label: isLine ? stopLbl : r.drawBaseline, active: isLine, testId: 'btn-draw-baseline', onClick: () => toggleDrawingTool('drawPolyline') },
        { label: r.demoFacade, onClick: applyDemoGeometryForActiveMode },
      ]),
      pair('facade.h', bindNum(fp, 'bottomHeightM', r.bottomHeight, 3, 300, 'facade.bottomHeightM'), bindNum(fp, 'topHeightM', r.topHeight, 6, 400, 'facade.topHeightM')),
      bindRange(fp, 'standoffDistanceM', r.standoffDistance, 5, 60, 'facade.standoffDistanceM'),
      pair('facade.ov', bindNum(fp, 'frontOverlapPct', r.facadeOverlapH, 40, 90, 'facade.frontOverlapPct'), bindNum(fp, 'sideOverlapPct', r.facadeOverlapV, 40, 90, 'facade.sideOverlapPct')),
      pair('facade.dir', bindSelect(fp, 'side', r.offsetSide, sideOpts, { id: 'facade.side' }), bindSelect(fp, 'scanPattern', r.scanPattern, patOpts, { id: 'facade.scanPattern' })),
    ];
  }

  if ((m.type === 'mappingPrism' || m.type === 'mappingCylinder') && m.solidParams) {
    const so = m.solidParams;
    return [
      actRow('solid.act', [
        { label: r.pickCenter, active: interactionTool.value === 'pickCenter', onClick: () => toggleSimpleMapTool('pickCenter') },
        { label: r.demoTowerOrbit, onClick: applyDemoGeometryForActiveMode },
      ]),
      pair('solid.rl', bindNum(so, 'radiusM', r.orbitRadius, 10, 200, 'solid.radiusM'), bindNum(so, 'layerIntervalM', r.layerInterval, 5, 60, 'solid.layerIntervalM')),
      pair('solid.h', bindNum(so, 'bottomHeightM', r.bottomHeight, 5, 300, 'solid.bottomHeightM'), bindNum(so, 'topHeightM', r.topHeight, 10, 400, 'solid.topHeightM')),
      pair('solid.ss', bindNum(so, 'standoffDistanceM', r.standoffDistance, 5, 80, 'solid.standoffDistanceM'), bindNum(so, 'sides', r.pointsPerRing, 4, 36, 'solid.sides', 1)),
      bindToggle(so, 'clockwise', r.clockwiseOrbit),
      bindToggle(so, 'includeTopCap', r.scanRoof),
    ];
  }

  if (m.type === 'surfaceInspect' && m.surfaceInspectParams) {
    const si = m.surfaceInspectParams;
    return [
      actRow('surf.act', [
        { label: r.demoSurfaceVolume, icon: 'building', onClick: applyDemoGeometryForActiveMode },
        { label: r.demoSurfaceAll, onClick: targetAllCampusVolumes },
      ]),
      bindRange(si, 'standoffDistanceM', r.inspectOffset, 5, 45, 'surface.standoffDistanceM'),
      pair(
        'surf.sp',
        bindNum(si, 'horizontalSpacingM', `${r.inspectSpacing} (H)`, 4, 50, 'surface.horizontalSpacingM'),
        bindNum(si, 'verticalSpacingM', `${r.inspectSpacing} (V)`, 4, 50, 'surface.verticalSpacingM'),
      ),
      bindToggle(si, 'useOrientedShoot', r.orientedShootActions, 'toggle-surface-oriented'),
      { kind: 'hint', id: 'surf.hint', testId: 'surface-shoot-hint', text: si.useOrientedShoot ? r.surfaceShootHintOriented : r.surfaceShootHintUniversal },
    ];
  }

  if (m.type === 'targetDetection' && m.patrolParams) {
    const pp = m.patrolParams, drawTool = pp.mode === 'area' ? 'drawPolygon' : 'drawPolyline';
    const isDrawing = interactionTool.value === drawTool;
    const modeOpts = [{ value: 'route', label: r.patrolModeRoute }, { value: 'area', label: r.patrolModeArea }];
    return [
      bindSelect(pp, 'mode', r.patrolPattern, modeOpts, { id: 'patrol.mode', onAfterChange: onPatrolModeChange }),
      actRow('patrol.act', [
        { label: isDrawing ? stopLbl : r.drawPatrol, active: isDrawing, onClick: () => toggleDrawingTool(drawTool) },
        { label: r.demoPatrol, onClick: applyDemoGeometryForActiveMode },
      ]),
      pair('patrol.ah', bindNum(pp, 'altitudeM', r.globalAlt, 15, 200, 'patrol.altitudeM'), bindNum(pp, 'scanHoverSec', r.hoverSeconds, 0, 30, 'patrol.scanHoverSec')),
    ];
  }
  return [];
});

const actionLabel = (type: WaypointActionType): string => (messages.value.right.actionTypes as Record<string, string>)[type] ?? type;
const patrolLabel = (t: PatrolTargetType): string => {
  const lbl = messages.value.right.targetLabels;
  return t === 'boat' ? lbl.vessel : t === 'custom' ? lbl.anomaly : lbl[t];
};
</script>

<template>
  <aside
    class="side-drawer right-inspector" :class="{ open: rightDrawerOpen }"
    data-testid="right-inspector" :aria-label="messages.right.regionAria"
  >
    <div class="panel-scroll">
      <div class="section-card">
        <div class="field-group" style="margin-bottom: 6px">
          <div class="field-label">
            <span>{{ messages.right.missionName }}</span>
            <div class="history-btns">
              <button
                type="button" class="btn btn-ghost btn-sm history-btn" :disabled="!canUndo"
                :title="messages.header.undo" :aria-label="messages.header.undo"
                data-testid="btn-undo" @click="undoMission"
              >↶</button>
              <button
                type="button" class="btn btn-ghost btn-sm history-btn" :disabled="!canRedo"
                :title="messages.header.redo" :aria-label="messages.header.redo"
                data-testid="btn-redo" @click="redoMission"
              >↷</button>
            </div>
          </div>
          <input
            v-model="mission.name" class="input" type="text" data-testid="input-mission-name"
            @input="recordCoalescedEdit('mission.name')" @blur="onMissionNameBlur"
          />
        </div>
        <div class="mode-badge-line">
          <div class="badge-pair">
            <span class="badge badge-info">{{ messages.modes[mission.type] }}</span>
            <span v-if="activeDrone.isDockAircraft" class="badge badge-pass" data-testid="badge-dock-aircraft">{{ messages.right.dockBadge }}</span>
          </div>
          <span class="drone-mini mono">
            {{ activeDrone.camera.sensorWidthMm }}×{{ activeDrone.camera.sensorHeightMm }}mm · {{ activeDrone.camera.focalLengthMm }}mm
          </span>
        </div>
      </div>

      <div class="section-card">
        <div class="section-title">{{ messages.right.aircraftSection }}</div>
        <FieldRow v-for="f in aircraftFields" :key="f.id" :field="f" />
      </div>

      <template v-if="mission.type === 'waypoint'">
        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.right.waypointList }}</span>
            <span class="badge badge-info mono">{{ mission.waypoints.length }}</span>
          </div>
          <div class="stack-btns" style="margin-bottom: 8px">
            <button
              type="button" class="btn btn-sm full-btn"
              :class="interactionTool === 'addWaypoint' ? 'btn-primary' : ''"
              data-testid="btn-add-waypoint-mode" @click="toggleSimpleMapTool('addWaypoint')"
            >
              <AppIcon name="plus" :size="13" />
              {{ interactionTool === 'addWaypoint' ? messages.right.cancelClickAdd : messages.right.clickMapToAdd }}
            </button>
            <div class="btn-row">
              <button type="button" class="btn btn-sm" data-testid="btn-campus-tour" @click="loadCampusSample('waypoint')">
                {{ messages.right.addSampleRoute }}
              </button>
              <button
                type="button" class="btn btn-sm btn-danger" data-testid="btn-clear-waypoints"
                :disabled="mission.waypoints.length === 0" @click="clearWaypoints"
              >
                {{ messages.right.clearWaypoints }}
              </button>
            </div>
          </div>

          <div ref="wpListRef" class="wp-list" @scroll.passive="wpListScrollTop = ($event.target as HTMLElement).scrollTop">
            <div class="wp-list-sizer" :style="{ height: `${virtualWpWindow.totalHeightPx}px`, paddingTop: `${virtualWpWindow.paddingTopPx}px` }">
              <div
                v-for="e in virtualWpWindow.items" :key="e.wp.id" class="list-item wp-item"
                :class="{ active: selectedWaypointIndex === e.idx }" :data-testid="`wp-item-${e.idx}`"
                @click="selectWaypoint(e.idx)"
              >
                <span class="wp-num mono">#{{ e.idx + 1 }}</span>
                <span class="wp-coords mono">{{ e.wp.alt.toFixed(1) }}m · {{ e.wp.actions.length }}{{ messages.right.wpActionShort }}</span>
                <div class="wp-actions-mini" @click.stop>
                  <button type="button" class="btn btn-ghost btn-icon btn-sm" :disabled="e.idx === 0" :title="messages.right.moveUp" :aria-label="messages.right.moveUp" @click="reorderWaypoint(e.idx, -1)">
                    <AppIcon name="chevronUp" :size="12" />
                  </button>
                  <button type="button" class="btn btn-ghost btn-icon btn-sm" :disabled="e.idx === virtualWpWindow.total - 1" :title="messages.right.moveDown" :aria-label="messages.right.moveDown" @click="reorderWaypoint(e.idx, 1)">
                    <AppIcon name="chevronDown" :size="12" />
                  </button>
                  <button type="button" class="btn btn-ghost btn-icon btn-sm" :title="messages.right.focusWp" :aria-label="messages.right.focusWp" @click="flyToWaypoint(e.idx)">
                    <AppIcon name="target" :size="12" />
                  </button>
                  <button type="button" class="btn btn-ghost btn-icon btn-sm" :title="messages.right.deleteWp" :aria-label="messages.right.deleteWp" @click="deleteWaypoint(e.idx)">
                    <AppIcon name="trash" :size="12" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div v-if="selectedWaypointIndex !== null && selectedWp" class="section-card" data-testid="selected-waypoint-editor">
          <div class="section-title"><span>{{ messages.right.selectedWaypoint }} #{{ selectedWaypointIndex + 1 }}</span></div>
          <FieldRow v-for="f in selectedWpFields" :key="f.id" :field="f" />

          <div class="divider" />
          <div class="section-title">{{ messages.right.actions }}</div>
          <div class="action-editor-list" data-testid="wp-action-list">
            <div v-for="act in selectedWp.actions" :key="act.id" class="action-card" :data-testid="`wp-action-${act.type}`">
              <div class="action-card-head">
                <span class="action-card-title">{{ actionLabel(act.type) }}</span>
                <button
                  type="button" class="chip-x" :title="messages.right.deleteWp"
                  :aria-label="messages.right.deleteWp" @click="removeWaypointAction(selectedWaypointIndex, act.id)"
                >×</button>
              </div>
              <div v-if="ACTION_NUM_FIELDS[act.type]" :class="ACTION_NUM_FIELDS[act.type]!.length > 1 ? 'action-param-grid' : 'action-param-row'">
                <label v-for="cfg in ACTION_NUM_FIELDS[act.type]" :key="cfg.field" class="action-field">
                  <span>{{ messages.right[cfg.labelKey] }}</span>
                  <input
                    class="input input-mini mono" type="number" :min="cfg.min" :max="cfg.max" step="any"
                    :value="act[cfg.field] ?? cfg.def"
                    @input="onActionNumInput(selectedWaypointIndex, act, cfg.field, cfg.min, cfg.max, $event)"
                    @change="onActionNumCommit(selectedWaypointIndex, act.id, cfg.field, cfg.def, $event)"
                    @blur="onActionNumCommit(selectedWaypointIndex, act.id, cfg.field, cfg.def, $event)"
                  />
                </label>
              </div>
              <div v-else-if="act.type === 'panoShot'" class="action-param-row">
                <label>{{ messages.right.actionParamPano }}</label>
                <select
                  class="select input-mini" :value="act.panoMode ?? 'panoShot_360'"
                  @change="updateWaypointAction(selectedWaypointIndex, act.id, { panoMode: ($event.target as HTMLSelectElement).value as (typeof PANO_MODES)[number] }, { discrete: true })"
                >
                  <option v-for="pm in PANO_MODES" :key="pm" :value="pm">{{ messages.right.panoModes[pm] }}</option>
                </select>
              </div>
              <div v-else-if="act.type === 'takePhoto'" class="action-param-row">
                <label>{{ messages.right.actionParamSuffix }}</label>
                <input
                  class="input input-mini mono" type="text" :value="act.fileSuffix ?? ''"
                  @input="updateWaypointAction(selectedWaypointIndex, act.id, { fileSuffix: ($event.target as HTMLInputElement).value }, { coalescedKey: `act:${selectedWaypointIndex}:${act.id}:fileSuffix` })"
                  @blur="endCoalescedUndo"
                />
              </div>
            </div>
          </div>

          <div class="action-add-row">
            <select v-model="newActionType" class="select" style="flex: 1" data-testid="select-new-action">
              <option v-for="at in ACTION_TYPES" :key="at" :value="at">{{ actionLabel(at) }}</option>
            </select>
            <button
              type="button" class="btn btn-sm btn-primary" style="flex: 0 0 34px"
              :title="messages.right.addAction" :aria-label="messages.right.addAction"
              data-testid="btn-add-action" @click="addWaypointAction(selectedWaypointIndex, newActionType)"
            >
              <AppIcon name="plus" :size="12" />
            </button>
          </div>
        </div>
      </template>

      <div v-else-if="paramFields.length" class="section-card">
        <div class="section-title">{{ messages.right.paramsSection }}</div>
        <FieldRow v-for="f in paramFields" :key="f.id" :field="f" />
        <div v-if="mission.type === 'targetDetection' && mission.patrolParams" class="field-group" style="margin-top: 8px">
          <label class="field-label">{{ messages.right.targetClasses }}</label>
          <div class="target-chips">
            <button
              v-for="t in PATROL_TARGETS" :key="t" type="button" class="target-chip"
              :class="{ active: mission.patrolParams.targetTypes.includes(t) }"
              @click="togglePatrolTarget(t)"
            >
              {{ patrolLabel(t) }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.right-inspector {
  --drawer-w: var(--right-w); --drawer-mob-w: min(320px, 90vw); --drawer-off: 100%;
  border-left: 1px solid var(--border-subtle); right: 0;
}
.history-btns { display: inline-flex; gap: 2px; }
.history-btn { height: 20px; min-width: 22px; padding: 0 5px; font-size: 13px; }
.mode-badge-line { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.badge-pair { display: inline-flex; align-items: center; gap: 4px; }
.drone-mini { font-size: 10.5px; color: var(--text-muted); }
:deep(.param-hint) { margin: 3px 0 0 0; font-size: 11px; color: var(--text-secondary); line-height: 1.4; }
.action-add-row { display: flex; gap: 6px; margin-top: 6px; }
.wp-list { max-height: 185px; overflow-y: auto; }
.wp-list-sizer { box-sizing: border-box; }
.wp-item { height: 32px; margin-bottom: 4px; padding: 0 7px; }
.wp-item:last-child { margin-bottom: 0; }
.wp-num { font-weight: 700; font-size: 11.5px; color: var(--accent); }
.wp-coords { flex: 1; font-size: 11px; color: var(--text-secondary); }
.wp-actions-mini { display: flex; align-items: center; gap: 1px; }
.action-editor-list { display: flex; flex-direction: column; gap: 6px; }
.action-card { padding: 6px 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-subtle); background: var(--bg-input); }
.action-card-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.action-card-title { font-size: 11.5px; font-weight: 600; color: var(--accent); }
.action-param-row {
  display: flex; align-items: center; justify-content: space-between;
  gap: 8px; margin-top: 5px; font-size: 11px; color: var(--text-secondary);
}
.action-param-row .action-field { display: flex; align-items: center; justify-content: space-between; gap: 8px; width: 100%; }
.action-param-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 6px; margin-top: 5px; }
.action-param-grid .action-field { display: flex; flex-direction: column; gap: 2px; font-size: 10.5px; color: var(--text-secondary); }
.input-mini { height: 24px; padding: 0 6px; font-size: 11px; max-width: 120px; }
.action-param-grid .input-mini { max-width: none; }
.chip-x { border: none; background: transparent; color: var(--text-secondary); padding: 0 4px; font-size: 14px; font-weight: 700; }
.chip-x:hover { color: var(--danger); }
.target-chips { display: flex; flex-wrap: wrap; gap: 5px; }
.target-chip {
  padding: 4px 8px; border-radius: 999px; border: 1px solid var(--border-subtle);
  background: var(--bg-input); color: var(--text-secondary); font-size: 11px; font-weight: 500;
}
.target-chip.active { border-color: var(--border-accent); background: var(--accent-soft); color: var(--accent); }
</style>
