<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  ExitOnRcLostAction,
  FinishAction,
  GeoPoint2D,
  HeightMode,
  PatrolTargetType,
  WaypointAction,
  WaypointActionType,
  WaypointHeadingMode,
  WaypointTurnMode,
} from '@open-wayline/core';
import { messages } from '../i18n';
import {
  activeDrone,
  addWaypointAction,
  applyDemoGeometryForActiveMode,
  applyGlobalAltSpeedToAllWaypoints,
  applyGsdToAreaAltitude,
  canRedo,
  canUndo,
  clearSurfaceSamplePoints,
  commitUndoSnapshot,
  deleteWaypoint,
  djiStrictMode,
  droneCatalog,
  endCoalescedUndo,
  ensureNonBlankMissionName,
  getSceneController,
  handleGuideVertexDelete,
  importSurveyBoundaryFile,
  insertWaypointAfter,
  interactionTool,
  loadCampusSample,
  mission,
  recordCoalescedEdit,
  recordDiscreteEdit,
  redoMission,
  removeWaypointAction,
  reorderWaypoint,
  reverseWaypoints,
  rightDrawerOpen,
  scheduleCompile,
  selectWaypoint,
  selectedWaypointIndex,
  setDjiStrictMode,
  setTool,
  snapTakeoffNearFirstWaypoint,
  switchMissionMode,
  targetAllCampusVolumes,
  toggleDrawingTool,
  undoMission,
  updateWaypointAction,
  updateWaypointAt,
} from '../store/studioStore';
import { getWaypointVisualAlt, type GuideVertexTarget } from '../cesium/sceneController';
import AppIcon from './AppIcon.vue';

const newActionType = ref<WaypointActionType>('takePhoto');
const boundaryFileInputRef = ref<HTMLInputElement | null>(null);
const showVertexList = ref(false);

const FINISH_ACTIONS: FinishAction[] = [
  'goHome',
  'noAction',
  'autoLand',
  'gotoFirstWaypoint',
];

const RC_LOST_ACTIONS: ExitOnRcLostAction[] = ['goBack', 'landing', 'hover'];

const HEADING_MODES: WaypointHeadingMode[] = [
  'followWayline',
  'fixed',
  'smoothTransition',
  'towardPOI',
  'manually',
];

const HEIGHT_MODES: HeightMode[] = [
  'relativeToStartPoint',
  'EGM96',
  'WGS84',
  'aboveGroundLevel',
  'realTimeFollowSurface',
];

const ACTION_TYPES: WaypointActionType[] = [
  'takePhoto',
  'orientedShoot',
  'gimbalRotate',
  'zoom',
  'startRecord',
  'stopRecord',
  'hover',
  'rotateYaw',
  'panoShot',
];

const PATROL_TARGETS: PatrolTargetType[] = [
  'person',
  'vehicle',
  'boat',
  'fire',
  'smoke',
  'custom',
];

const TURN_MODES: WaypointTurnMode[] = [
  'toPointAndStopWithDiscontinuityCurvature',
  'toPointAndStopWithContinuityCurvature',
  'toPointAndPassWithContinuityCurvature',
  'coordinateTurn',
];

const PANO_MODES: Array<'panoShot_360' | 'panoShot_180' | 'panoShot_wide'> = [
  'panoShot_360',
  'panoShot_180',
  'panoShot_wide',
];

function toggleSimpleMapTool(
  tool: 'addWaypoint' | 'pickCenter' | 'pickTakeoff' | 'pickPoi' | 'sampleSurfacePoint',
): void {
  if (interactionTool.value === tool) {
    setTool('select');
    return;
  }
  setTool(tool);
  if (window.innerWidth <= 900) {
    rightDrawerOpen.value = false;
  }
}

async function handleBoundaryFileChange(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) {
    await importSurveyBoundaryFile(file);
  }
  input.value = '';
}

function onRcLostChange(): void {
  mission.value.config.exitOnRcLost = 'executeLostAction';
  recordDiscreteEdit(true);
}

const activeEditableVertices = computed<{
  target: GuideVertexTarget;
  targetId?: string;
  minCount: number;
  points: GeoPoint2D[];
} | null>(() => {
  const m = mission.value;
  if ((m.type === 'mapping2d' || m.type === 'mapping3d') && m.areaParams) {
    return { target: 'area', minCount: 3, points: m.areaParams.polygon };
  }
  if (m.type === 'mappingStrip' && m.stripParams) {
    return { target: 'strip', minCount: 2, points: m.stripParams.polyline };
  }
  if (m.type === 'facade' && m.facadeParams) {
    return { target: 'facade', minCount: 2, points: m.facadeParams.baseline };
  }
  if (m.type === 'mappingPrism' && m.solidParams?.footprint) {
    return { target: 'prism', minCount: 3, points: m.solidParams.footprint };
  }
  if (m.type === 'surfaceInspect' && m.surfaceInspectParams?.volumes[0]) {
    const vol = m.surfaceInspectParams.volumes[0];
    return { target: 'surface', targetId: vol.id, minCount: 3, points: vol.footprint };
  }
  if (m.type === 'targetDetection' && m.patrolParams) {
    return m.patrolParams.mode === 'area'
      ? { target: 'patrolPoly', minCount: 3, points: m.patrolParams.polygon }
      : { target: 'patrolRoute', minCount: 2, points: m.patrolParams.route };
  }
  return null;
});

function toggleObliqueMode(): void {
  if (mission.value.type === 'mapping2d') {
    switchMissionMode('mapping3d');
  } else if (mission.value.type === 'mapping3d') {
    switchMissionMode('mapping2d');
  }
}

function togglePatrolTarget(target: PatrolTargetType): void {
  const pp = mission.value.patrolParams;
  if (!pp) return;
  commitUndoSnapshot();
  if (pp.targetTypes.includes(target)) {
    pp.targetTypes = pp.targetTypes.filter((t) => t !== target);
  } else {
    pp.targetTypes = [...pp.targetTypes, target];
  }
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

function onMissionNameBlur(): void {
  ensureNonBlankMissionName();
  endCoalescedUndo();
}

function clearWaypoints(): void {
  if (interactionTool.value !== 'select') {
    setTool('select');
  }
  if (mission.value.waypoints.length === 0) return;
  commitUndoSnapshot();
  mission.value.waypoints = [];
  selectedWaypointIndex.value = null;
  scheduleCompile(true);
}

function onPatrolModeChange(): void {
  if (interactionTool.value === 'drawPolygon' || interactionTool.value === 'drawPolyline') {
    setTool('select');
  }
  recordDiscreteEdit(true);
}

/**
 * Safely parses numeric input without writing 0 or NaN when the user temporarily
 * clears an input while backspacing.
 */
function parseValidNumber(ev: Event, min: number, max: number): number | null {
  const raw = (ev.target as HTMLInputElement).value.trim();
  if (raw === '') return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < min || num > max) return null;
  return num;
}

function onWaypointNumberInput(
  idx: number,
  field: 'lng' | 'lat' | 'alt' | 'speedMs' | 'headingDeg' | 'gimbalPitchDeg',
  min: number,
  max: number,
  ev: Event,
): void {
  const val = parseValidNumber(ev, min, max);
  if (val === null) return;
  updateWaypointAt(idx, { [field]: val }, false, { coalescedKey: `wp:${idx}:${field}` });
}

function onActionNumberInput(
  wpIdx: number,
  act: WaypointAction,
  field: 'gimbalPitchDeg' | 'aircraftHeadingDeg' | 'zoomRatio' | 'hoverTimeSec',
  min: number,
  max: number,
  ev: Event,
): void {
  const val = parseValidNumber(ev, min, max);
  if (val === null) return;
  updateWaypointAction(
    wpIdx,
    act.id,
    { [field]: val },
    { coalescedKey: `act:${wpIdx}:${act.id}:${field}` },
  );
}

function actionTypeLabel(type: WaypointActionType): string {
  const map = messages.value.right.actionTypes as Record<string, string>;
  return map[type] ?? type;
}

function turnModeLabel(tm: WaypointTurnMode): string {
  return messages.value.right.turnModes[tm] ?? tm;
}

function patrolLabel(target: PatrolTargetType): string {
  const map: Record<PatrolTargetType, string> = {
    person: messages.value.right.targetLabels.person,
    vehicle: messages.value.right.targetLabels.vehicle,
    boat: messages.value.right.targetLabels.vessel,
    fire: messages.value.right.targetLabels.fire,
    smoke: messages.value.right.targetLabels.smoke,
    custom: messages.value.right.targetLabels.anomaly,
  };
  return map[target];
}
</script>

<template>
  <aside
    class="right-inspector"
    :class="{ open: rightDrawerOpen }"
    data-testid="right-inspector"
    :aria-label="messages.right.regionAria"
  >
    <div class="inspector-scroll">
      <input
        ref="boundaryFileInputRef"
        type="file"
        accept=".kml,.geojson,.json"
        class="sr-only"
        data-testid="input-inspector-boundary-file"
        @change="handleBoundaryFileChange"
      />

      <!-- Mission Identity + Undo/Redo -->
      <div class="section-card">
        <div class="field-group" style="margin-bottom: 6px">
          <div class="field-label">
            <span>{{ messages.right.missionName }}</span>
            <div class="history-btns">
              <button
                type="button"
                class="btn btn-ghost btn-sm history-btn"
                :disabled="!canUndo"
                :title="messages.header.undo"
                :aria-label="messages.header.undo"
                data-testid="btn-undo"
                @click="undoMission"
              >
                ↶
              </button>
              <button
                type="button"
                class="btn btn-ghost btn-sm history-btn"
                :disabled="!canRedo"
                :title="messages.header.redo"
                :aria-label="messages.header.redo"
                data-testid="btn-redo"
                @click="redoMission"
              >
                ↷
              </button>
            </div>
          </div>
          <input
            :value="mission.name"
            class="input"
            type="text"
            data-testid="input-mission-name"
            @input="
              mission.name = ($event.target as HTMLInputElement).value;
              recordCoalescedEdit('mission.name');
            "
            @blur="onMissionNameBlur"
          />
        </div>
        <div class="mode-badge-line">
          <div class="badge-pair">
            <span class="badge badge-info">{{ messages.modes[mission.type] }}</span>
            <span
              v-if="activeDrone.isDockAircraft"
              class="badge badge-pass"
              data-testid="badge-dock-aircraft"
            >
              {{ messages.right.dockBadge }}
            </span>
          </div>
          <span class="drone-mini mono">
            {{ activeDrone.camera.sensorWidthMm }}×{{ activeDrone.camera.sensorHeightMm }}mm ·
            {{ activeDrone.camera.focalLengthMm }}mm
          </span>
        </div>
      </div>

      <!-- Aircraft, Payload & 5-Mode Height Datum -->
      <div class="section-card">
        <div class="section-title">{{ messages.right.aircraftSection }}</div>

        <div class="field-group">
          <label class="field-label">{{ messages.right.droneModel }}</label>
          <select
            v-model="mission.droneId"
            class="select"
            data-testid="select-drone-model"
            @change="recordDiscreteEdit(true)"
          >
            <option v-for="d in droneCatalog" :key="d.id" :value="d.id">
              {{ d.name }}
            </option>
          </select>
        </div>

        <div class="field-group">
          <label class="field-label">{{ messages.right.heightMode }}</label>
          <select
            v-model="mission.config.heightMode"
            class="select"
            data-testid="select-height-mode"
            @change="recordDiscreteEdit(true)"
          >
            <option v-for="hm in HEIGHT_MODES" :key="hm" :value="hm">
              {{ messages.right.heightModes[hm] }}
            </option>
          </select>
        </div>

        <div class="field-row">
          <div class="field-group" style="margin-bottom: 0">
            <label class="field-label">{{ messages.right.globalSpeed }}</label>
            <input
              v-model.number="mission.config.globalSpeedMs"
              class="input mono"
              type="number"
              min="1"
              max="20"
              step="any"
              @input="recordCoalescedEdit('config.globalSpeedMs')"
              @change="endCoalescedUndo"
            />
          </div>
          <div class="field-group" style="margin-bottom: 0">
            <label class="field-label">{{ messages.right.takeoffAlt }}</label>
            <input
              v-model.number="mission.config.takeoffPoint.alt"
              class="input mono"
              type="number"
              min="-100"
              max="5000"
              step="any"
              @input="recordCoalescedEdit('config.takeoffAlt')"
              @change="endCoalescedUndo"
            />
          </div>
        </div>

        <div class="divider" />
        <div class="section-title">{{ messages.right.takeoffSection }}</div>

        <div class="field-row">
          <div class="field-group" style="margin-bottom: 0">
            <label class="field-label">{{ messages.right.longitude }}</label>
            <input
              v-model.number="mission.config.takeoffPoint.lng"
              class="input mono"
              type="number"
              min="-180"
              max="180"
              step="0.0001"
              data-testid="input-takeoff-lng"
              @input="recordCoalescedEdit('config.takeoffLng')"
              @change="endCoalescedUndo"
            />
          </div>
          <div class="field-group" style="margin-bottom: 0">
            <label class="field-label">{{ messages.right.latitude }}</label>
            <input
              v-model.number="mission.config.takeoffPoint.lat"
              class="input mono"
              type="number"
              min="-90"
              max="90"
              step="0.0001"
              data-testid="input-takeoff-lat"
              @input="recordCoalescedEdit('config.takeoffLat')"
              @change="endCoalescedUndo"
            />
          </div>
        </div>

        <div class="btn-row" style="margin-top: 6px">
          <button
            type="button"
            class="btn btn-sm"
            :class="interactionTool === 'pickTakeoff' ? 'btn-primary' : ''"
            data-testid="btn-pick-takeoff"
            @click="toggleSimpleMapTool('pickTakeoff')"
          >
            {{
              interactionTool === 'pickTakeoff'
                ? messages.right.cancelPickTakeoff
                : messages.right.pickTakeoff
            }}
          </button>
          <button
            type="button"
            class="btn btn-sm"
            data-testid="btn-snap-takeoff"
            @click="snapTakeoffNearFirstWaypoint"
          >
            {{ messages.right.snapTakeoffFirst }}
          </button>
        </div>

        <div class="field-row" style="margin-top: 8px">
          <div class="field-group" style="margin-bottom: 0">
            <label class="field-label">{{ messages.right.takeoffSecHeight }}</label>
            <input
              v-model.number="mission.config.takeoffSecurityHeightM"
              class="input mono"
              type="number"
              min="2"
              max="500"
              step="any"
              @input="recordCoalescedEdit('config.takeoffSecurityHeightM')"
              @change="endCoalescedUndo"
            />
          </div>
          <div class="field-group" style="margin-bottom: 0">
            <label class="field-label">{{ messages.right.rthAltitude }}</label>
            <input
              class="input mono"
              type="number"
              min="15"
              max="500"
              step="any"
              :value="mission.config.autoRthAltitudeM ?? 100"
              @input="
                mission.config.autoRthAltitudeM = Number(($event.target as HTMLInputElement).value) || 100;
                recordCoalescedEdit('config.autoRthAltitudeM');
              "
              @change="endCoalescedUndo"
            />
          </div>
        </div>

        <div class="field-row" style="margin-top: 8px">
          <div class="field-group" style="margin-bottom: 0">
            <label class="field-label">{{ messages.right.finishActionLabel }}</label>
            <select
              v-model="mission.config.finishAction"
              class="select"
              data-testid="select-finish-action"
              @change="recordDiscreteEdit(true)"
            >
              <option v-for="fa in FINISH_ACTIONS" :key="fa" :value="fa">
                {{ messages.right.finishActions[fa] }}
              </option>
            </select>
          </div>
          <div class="field-group" style="margin-bottom: 0">
            <label class="field-label">{{ messages.right.rcLostLabel }}</label>
            <select
              v-model="mission.config.executeRcLostAction"
              class="select"
              data-testid="select-rc-lost-action"
              @change="onRcLostChange"
            >
              <option v-for="ra in RC_LOST_ACTIONS" :key="ra" :value="ra">
                {{ messages.right.rcLostActions[ra] }}
              </option>
            </select>
          </div>
        </div>

        <div class="toggle-row" style="margin-top: 8px">
          <span>{{ messages.right.strictExportToggle }}</span>
          <button
            type="button"
            class="switch"
            role="switch"
            :aria-checked="djiStrictMode"
            data-testid="toggle-strict-export"
            @click="setDjiStrictMode(!djiStrictMode)"
          />
        </div>
      </div>

      <!-- MODE 1: WAYPOINT -->
      <template v-if="mission.type === 'waypoint'">
        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.right.waypointList }}</span>
            <span class="badge badge-info mono">{{ mission.waypoints.length }}</span>
          </div>

          <div class="stack-btns" style="margin-bottom: 8px">
            <button
              type="button"
              class="btn btn-sm full-btn"
              :class="interactionTool === 'addWaypoint' ? 'btn-primary' : ''"
              data-testid="btn-add-waypoint-mode"
              @click="toggleSimpleMapTool('addWaypoint')"
            >
              <AppIcon name="plus" :size="13" />
              {{
                interactionTool === 'addWaypoint'
                  ? messages.right.cancelClickAdd
                  : messages.right.clickMapToAdd
              }}
            </button>
            <div class="btn-row">
              <button
                type="button"
                class="btn btn-sm"
                data-testid="btn-campus-tour"
                @click="loadCampusSample('waypoint')"
              >
                {{ messages.right.addSampleRoute }}
              </button>
              <button
                type="button"
                class="btn btn-sm"
                :disabled="mission.waypoints.length < 2"
                data-testid="btn-reverse-route"
                @click="reverseWaypoints"
              >
                {{ messages.right.reverseRoute }}
              </button>
            </div>
            <div class="btn-row">
              <button
                type="button"
                class="btn btn-sm"
                :disabled="mission.waypoints.length === 0"
                data-testid="btn-apply-global-all"
                @click="applyGlobalAltSpeedToAllWaypoints"
              >
                {{ messages.right.applyGlobalToAll }}
              </button>
              <button
                type="button"
                class="btn btn-sm btn-danger"
                data-testid="btn-clear-waypoints"
                :disabled="mission.waypoints.length === 0"
                @click="clearWaypoints"
              >
                {{ messages.right.clearWaypoints }}
              </button>
            </div>
          </div>

          <div class="wp-list">
            <div
              v-for="(wp, idx) in mission.waypoints"
              :key="wp.id"
              class="wp-item"
              :class="{ active: selectedWaypointIndex === idx }"
              :data-testid="`wp-item-${idx}`"
              @click="selectWaypoint(idx)"
            >
              <span class="wp-num mono">#{{ idx + 1 }}</span>
              <span class="wp-coords mono">
                {{ wp.alt.toFixed(1) }}m · {{ wp.actions.length }}{{ messages.right.wpActionShort }}
              </span>
              <div class="wp-actions-mini" @click.stop>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon btn-sm"
                  :disabled="idx === 0"
                  :title="messages.right.moveUp"
                  :aria-label="messages.right.moveUp"
                  @click="reorderWaypoint(idx, -1)"
                >
                  <AppIcon name="chevronUp" :size="12" />
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon btn-sm"
                  :disabled="idx === mission.waypoints.length - 1"
                  :title="messages.right.moveDown"
                  :aria-label="messages.right.moveDown"
                  @click="reorderWaypoint(idx, 1)"
                >
                  <AppIcon name="chevronDown" :size="12" />
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon btn-sm"
                  :title="messages.right.focusWp"
                  :aria-label="messages.right.focusWp"
                  @click="flyToWaypoint(idx)"
                >
                  <AppIcon name="target" :size="12" />
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon btn-sm"
                  :title="messages.right.deleteWp"
                  :aria-label="messages.right.deleteWp"
                  @click="deleteWaypoint(idx)"
                >
                  <AppIcon name="trash" :size="12" />
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Selected Waypoint Editor -->
        <div
          v-if="selectedWaypointIndex !== null && mission.waypoints[selectedWaypointIndex]"
          class="section-card"
          data-testid="selected-waypoint-editor"
        >
          <div class="section-title">
            <span>{{ messages.right.selectedWaypoint }} #{{ selectedWaypointIndex + 1 }}</span>
            <button
              type="button"
              class="btn btn-sm"
              data-testid="btn-insert-wp-after"
              @click="insertWaypointAfter(selectedWaypointIndex)"
            >
              <AppIcon name="plus" :size="11" />
              {{ messages.right.insertWpAfter }}
            </button>
          </div>

          <div class="field-row" style="margin-bottom: 8px">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.longitude }}</label>
              <input
                class="input mono"
                type="number"
                min="-180"
                max="180"
                step="0.0001"
                data-testid="input-wp-lng"
                :value="mission.waypoints[selectedWaypointIndex]!.lng"
                @input="onWaypointNumberInput(selectedWaypointIndex, 'lng', -180, 180, $event)"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.latitude }}</label>
              <input
                class="input mono"
                type="number"
                min="-90"
                max="90"
                step="0.0001"
                data-testid="input-wp-lat"
                :value="mission.waypoints[selectedWaypointIndex]!.lat"
                @input="onWaypointNumberInput(selectedWaypointIndex, 'lat', -90, 90, $event)"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.altitude }}</label>
              <input
                class="input mono"
                type="number"
                min="2"
                max="500"
                step="any"
                required
                data-testid="input-wp-alt"
                :value="mission.waypoints[selectedWaypointIndex]!.alt"
                @input="onWaypointNumberInput(selectedWaypointIndex, 'alt', 2, 500, $event)"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.speed }}</label>
              <input
                class="input mono"
                type="number"
                min="1"
                max="20"
                step="any"
                required
                data-testid="input-wp-speed"
                :value="
                  mission.waypoints[selectedWaypointIndex]!.speedMs ??
                  mission.config.globalSpeedMs
                "
                @input="onWaypointNumberInput(selectedWaypointIndex, 'speedMs', 1, 20, $event)"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="field-row" style="margin-top: 8px">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.heading }}</label>
              <input
                class="input mono"
                type="number"
                min="-180"
                max="360"
                step="any"
                :value="mission.waypoints[selectedWaypointIndex]!.headingDeg ?? 0"
                @input="onWaypointNumberInput(selectedWaypointIndex, 'headingDeg', -180, 360, $event)"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.gimbal }}</label>
              <input
                class="input mono"
                type="number"
                min="-90"
                max="35"
                step="any"
                :value="mission.waypoints[selectedWaypointIndex]!.gimbalPitchDeg ?? -25"
                @input="onWaypointNumberInput(selectedWaypointIndex, 'gimbalPitchDeg', -90, 35, $event)"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="field-group" style="margin-top: 8px">
            <label class="field-label">{{ messages.right.headingModeLabel }}</label>
            <select
              class="select"
              data-testid="select-wp-heading-mode"
              :value="
                mission.waypoints[selectedWaypointIndex]!.headingMode ??
                mission.config.globalHeadingMode
              "
              @change="
                updateWaypointAt(
                  selectedWaypointIndex,
                  {
                    headingMode: ($event.target as HTMLSelectElement).value as WaypointHeadingMode,
                  },
                  true,
                  { discrete: true },
                )
              "
            >
              <option v-for="hm in HEADING_MODES" :key="hm" :value="hm">
                {{ messages.right.headingModes[hm] }}
              </option>
            </select>
          </div>

          <div
            v-if="
              (mission.waypoints[selectedWaypointIndex]!.headingMode ??
                mission.config.globalHeadingMode) === 'towardPOI' ||
              interactionTool === 'pickPoi'
            "
            style="margin-top: 6px"
          >
            <button
              type="button"
              class="btn btn-sm full-btn"
              :class="interactionTool === 'pickPoi' ? 'btn-primary' : ''"
              data-testid="btn-pick-poi"
              @click="toggleSimpleMapTool('pickPoi')"
            >
              <AppIcon name="target" :size="12" />
              {{
                interactionTool === 'pickPoi'
                  ? messages.right.cancelPickPoi
                  : messages.right.pickPoi
              }}
            </button>
            <div
              v-if="mission.waypoints[selectedWaypointIndex]!.poiPoint"
              class="param-hint mono"
            >
              POI: {{ mission.waypoints[selectedWaypointIndex]!.poiPoint!.lng.toFixed(5) }}°,
              {{ mission.waypoints[selectedWaypointIndex]!.poiPoint!.lat.toFixed(5) }}°
            </div>
          </div>

          <div class="field-group" style="margin-top: 8px">
            <label class="field-label">{{ messages.right.turnMode }}</label>
            <select
              class="select"
              data-testid="select-turn-mode"
              :value="mission.waypoints[selectedWaypointIndex]!.turnMode ?? TURN_MODES[0]"
              @change="
                updateWaypointAt(
                  selectedWaypointIndex,
                  {
                    turnMode: ($event.target as HTMLSelectElement).value as WaypointTurnMode,
                  },
                  true,
                  { discrete: true },
                )
              "
            >
              <option v-for="tm in TURN_MODES" :key="tm" :value="tm">
                {{ turnModeLabel(tm) }}
              </option>
            </select>
          </div>

          <div class="divider" />
          <div class="section-title">{{ messages.right.actions }}</div>
          <div class="action-editor-list" data-testid="wp-action-list">
            <div
              v-for="act in mission.waypoints[selectedWaypointIndex]!.actions"
              :key="act.id"
              class="action-card"
              :data-testid="`wp-action-${act.type}`"
            >
              <div class="action-card-head">
                <span class="action-card-title">{{ actionTypeLabel(act.type) }}</span>
                <button
                  type="button"
                  class="chip-x"
                  :title="messages.right.deleteWp"
                  :aria-label="messages.right.deleteWp"
                  @click="removeWaypointAction(selectedWaypointIndex, act.id)"
                >
                  ×
                </button>
              </div>

              <!-- Inline Editable Action Parameters for all configurable action types -->
              <div v-if="act.type === 'gimbalRotate'" class="action-param-row">
                <label>{{ messages.right.actionParamPitch }}</label>
                <input
                  class="input input-mini mono"
                  type="number"
                  min="-90"
                  max="35"
                  step="any"
                  :value="act.gimbalPitchDeg ?? -45"
                  @input="onActionNumberInput(selectedWaypointIndex, act, 'gimbalPitchDeg', -90, 35, $event)"
                  @change="endCoalescedUndo"
                />
              </div>

              <div v-else-if="act.type === 'orientedShoot'" class="action-param-grid">
                <label>
                  <span>{{ messages.right.actionParamPitch }}</span>
                  <input
                    class="input input-mini mono"
                    type="number"
                    min="-90"
                    max="35"
                    step="any"
                    :value="act.gimbalPitchDeg ?? -20"
                    @input="onActionNumberInput(selectedWaypointIndex, act, 'gimbalPitchDeg', -90, 35, $event)"
                    @change="endCoalescedUndo"
                  />
                </label>
                <label>
                  <span>{{ messages.right.actionParamYaw }}</span>
                  <input
                    class="input input-mini mono"
                    type="number"
                    min="-180"
                    max="360"
                    step="any"
                    :value="act.aircraftHeadingDeg ?? 0"
                    @input="onActionNumberInput(selectedWaypointIndex, act, 'aircraftHeadingDeg', -180, 360, $event)"
                    @change="endCoalescedUndo"
                  />
                </label>
              </div>

              <div v-else-if="act.type === 'zoom'" class="action-param-row">
                <label>{{ messages.right.actionParamZoom }}</label>
                <input
                  class="input input-mini mono"
                  type="number"
                  min="1"
                  max="56"
                  step="any"
                  :value="act.zoomRatio ?? 2"
                  @input="onActionNumberInput(selectedWaypointIndex, act, 'zoomRatio', 1, 56, $event)"
                  @change="endCoalescedUndo"
                />
              </div>

              <div v-else-if="act.type === 'hover'" class="action-param-row">
                <label>{{ messages.right.actionParamHover }}</label>
                <input
                  class="input input-mini mono"
                  type="number"
                  min="1"
                  max="300"
                  step="any"
                  :value="act.hoverTimeSec ?? 3"
                  @input="onActionNumberInput(selectedWaypointIndex, act, 'hoverTimeSec', 1, 300, $event)"
                  @change="endCoalescedUndo"
                />
              </div>

              <div v-else-if="act.type === 'rotateYaw'" class="action-param-row">
                <label>{{ messages.right.actionParamYaw }}</label>
                <input
                  class="input input-mini mono"
                  type="number"
                  min="-180"
                  max="360"
                  step="any"
                  :value="act.aircraftHeadingDeg ?? 90"
                  @input="onActionNumberInput(selectedWaypointIndex, act, 'aircraftHeadingDeg', -180, 360, $event)"
                  @change="endCoalescedUndo"
                />
              </div>

              <div v-else-if="act.type === 'panoShot'" class="action-param-row">
                <label>{{ messages.right.actionParamPano }}</label>
                <select
                  class="select input-mini"
                  :value="act.panoMode ?? 'panoShot_360'"
                  @change="
                    updateWaypointAction(
                      selectedWaypointIndex,
                      act.id,
                      {
                        panoMode: ($event.target as HTMLSelectElement).value as
                          | 'panoShot_360'
                          | 'panoShot_180'
                          | 'panoShot_wide',
                      },
                      { discrete: true },
                    )
                  "
                >
                  <option v-for="pm in PANO_MODES" :key="pm" :value="pm">
                    {{ messages.right.panoModes[pm] }}
                  </option>
                </select>
              </div>

              <div v-else-if="act.type === 'takePhoto'" class="action-param-row">
                <label>{{ messages.right.actionParamSuffix }}</label>
                <input
                  class="input input-mini mono"
                  type="text"
                  :value="act.fileSuffix ?? ''"
                  @input="
                    updateWaypointAction(
                      selectedWaypointIndex,
                      act.id,
                      {
                        fileSuffix: ($event.target as HTMLInputElement).value,
                      },
                      { coalescedKey: `act:${selectedWaypointIndex}:${act.id}:fileSuffix` },
                    )
                  "
                  @blur="endCoalescedUndo"
                />
              </div>
            </div>
          </div>

          <div class="action-add-row" style="margin-top: 6px">
            <select v-model="newActionType" class="select" style="flex: 1" data-testid="select-new-action">
              <option v-for="at in ACTION_TYPES" :key="at" :value="at">
                {{ actionTypeLabel(at) }}
              </option>
            </select>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              style="flex: 0 0 34px"
              :title="messages.right.addAction"
              :aria-label="messages.right.addAction"
              data-testid="btn-add-action"
              @click="addWaypointAction(selectedWaypointIndex, newActionType)"
            >
              <AppIcon name="plus" :size="12" />
            </button>
          </div>
        </div>
      </template>

      <!-- MODE 2: MAPPING 2D & 3D OBLIQUE -->
      <template v-else-if="(mission.type === 'mapping2d' || mission.type === 'mapping3d') && mission.areaParams">
        <div class="section-card">
          <div class="section-title">{{ messages.right.paramsSection }}</div>
          <div class="btn-row" style="margin-bottom: 10px">
            <button
              type="button"
              class="btn btn-sm"
              :class="interactionTool === 'drawPolygon' ? 'btn-primary' : ''"
              data-testid="btn-draw-polygon"
              @click="toggleDrawingTool('drawPolygon')"
            >
              {{
                interactionTool === 'drawPolygon' ? messages.left.stopDraw : messages.right.drawPolygon
              }}
            </button>
            <button type="button" class="btn btn-sm" @click="applyDemoGeometryForActiveMode">
              {{ messages.right.demoPolygon }}
            </button>
          </div>

          <div class="field-group">
            <div class="field-label">
              <span>{{ messages.right.globalAlt }}</span>
              <span class="mono">{{ mission.areaParams.altitudeM }} m</span>
            </div>
            <input
              v-model.number="mission.areaParams.altitudeM"
              class="range-input"
              type="range"
              min="25"
              max="280"
              step="1"
              data-testid="slider-area-alt"
              @input="recordCoalescedEdit('area.altitudeM')"
              @change="endCoalescedUndo"
            />
          </div>

          <div class="field-group">
            <div class="field-label">
              <span>{{ messages.right.gsdTarget }}</span>
              <span class="mono">{{ (mission.areaParams.targetGsdCm ?? 2.7).toFixed(1) }} cm/px</span>
            </div>
            <input
              class="range-input"
              type="range"
              min="0.8"
              max="8"
              step="0.1"
              :value="mission.areaParams.targetGsdCm ?? 2.7"
              @input="applyGsdToAreaAltitude(Number(($event.target as HTMLInputElement).value))"
              @change="endCoalescedUndo"
            />
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.frontOverlap }}</label>
              <input
                v-model.number="mission.areaParams.frontOverlapPct"
                class="input mono"
                type="number"
                step="any"
                min="30"
                max="95"
                @input="recordCoalescedEdit('area.frontOverlapPct')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.sideOverlap }}</label>
              <input
                v-model.number="mission.areaParams.sideOverlapPct"
                class="input mono"
                type="number"
                step="any"
                min="30"
                max="95"
                @input="recordCoalescedEdit('area.sideOverlapPct')"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="field-row" style="margin-top: 8px">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.shootAngle }}</label>
              <input
                v-model.number="mission.areaParams.flightAngleDeg"
                class="input mono"
                type="number"
                step="any"
                min="0"
                max="359"
                @input="recordCoalescedEdit('area.flightAngleDeg')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.margin }}</label>
              <input
                v-model.number="mission.areaParams.marginM"
                class="input mono"
                type="number"
                step="any"
                min="0"
                max="100"
                @input="recordCoalescedEdit('area.marginM')"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="divider" />
          <div class="field-group">
            <label class="field-label">{{ messages.right.shootMode }}</label>
            <select
              v-model="mission.areaParams.shootMode"
              class="select"
              data-testid="select-area-shoot-mode"
              @change="recordDiscreteEdit(true)"
            >
              <option value="distance">{{ messages.right.shootDistance }}</option>
              <option value="time">{{ messages.right.shootTime }}</option>
            </select>
          </div>

          <div class="toggle-row">
            <span>{{ messages.right.hoverAtWaypoints }}</span>
            <button
              type="button"
              class="switch"
              role="switch"
              :aria-checked="Boolean(mission.areaParams.hoverAtWaypoints)"
              data-testid="toggle-area-hover"
              @click="
                commitUndoSnapshot();
                mission.areaParams.hoverAtWaypoints = !mission.areaParams.hoverAtWaypoints;
                scheduleCompile(true);
              "
            />
          </div>

          <div class="toggle-row">
            <span>{{ messages.right.oblique5Way }}</span>
            <button
              type="button"
              class="switch"
              role="switch"
              :aria-checked="mission.type === 'mapping3d'"
              data-testid="toggle-oblique-5way"
              @click="toggleObliqueMode"
            />
          </div>

          <div v-if="mission.type === 'mapping3d'" class="field-group" style="margin-top: 6px">
            <label class="field-label">{{ messages.right.obliquePitch }}</label>
            <input
              v-model.number="mission.areaParams.obliqueGimbalPitchDeg"
              class="input mono"
              type="number"
              step="any"
              min="-85"
              max="-20"
              @input="recordCoalescedEdit('area.obliqueGimbalPitchDeg')"
              @change="endCoalescedUndo"
            />
          </div>

          <div class="toggle-row">
            <span>{{ messages.right.elevationOptimize }}</span>
            <button
              type="button"
              class="switch"
              role="switch"
              :aria-checked="mission.areaParams.elevationOptimize"
              @click="
                commitUndoSnapshot();
                mission.areaParams.elevationOptimize = !mission.areaParams.elevationOptimize;
                scheduleCompile(true);
              "
            />
          </div>
        </div>
      </template>

      <!-- MODE 3: CORRIDOR STRIP -->
      <template v-else-if="mission.type === 'mappingStrip' && mission.stripParams">
        <div class="section-card">
          <div class="section-title">{{ messages.right.paramsSection }}</div>
          <div class="btn-row" style="margin-bottom: 10px">
            <button
              type="button"
              class="btn btn-sm"
              :class="interactionTool === 'drawPolyline' ? 'btn-primary' : ''"
              data-testid="btn-draw-polyline"
              @click="toggleDrawingTool('drawPolyline')"
            >
              {{
                interactionTool === 'drawPolyline' ? messages.left.stopDraw : messages.right.drawPolyline
              }}
            </button>
            <button type="button" class="btn btn-sm" @click="applyDemoGeometryForActiveMode">
              {{ messages.right.demoCorridor }}
            </button>
          </div>

          <div class="field-group">
            <div class="field-label">
              <span>{{ messages.right.globalAlt }}</span>
              <span class="mono">{{ mission.stripParams.altitudeM }} m</span>
            </div>
            <input
              v-model.number="mission.stripParams.altitudeM"
              class="range-input"
              type="range"
              min="25"
              max="260"
              @input="recordCoalescedEdit('strip.altitudeM')"
              @change="endCoalescedUndo"
            />
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.leftWidth }}</label>
              <input
                v-model.number="mission.stripParams.leftExtendM"
                class="input mono"
                type="number"
                step="any"
                min="5"
                max="300"
                @input="recordCoalescedEdit('strip.leftExtendM')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.rightWidth }}</label>
              <input
                v-model.number="mission.stripParams.rightExtendM"
                class="input mono"
                type="number"
                step="any"
                min="5"
                max="300"
                @input="recordCoalescedEdit('strip.rightExtendM')"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="field-group" style="margin-top: 8px">
            <label class="field-label">{{ messages.right.cuttingDistance }}</label>
            <input
              v-model.number="mission.stripParams.cuttingDistanceM"
              class="input mono"
              type="number"
              min="0"
              max="2000"
              step="any"
              @input="recordCoalescedEdit('strip.cuttingDistanceM')"
              @change="endCoalescedUndo"
            />
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.frontOverlap }}</label>
              <input
                v-model.number="mission.stripParams.frontOverlapPct"
                class="input mono"
                type="number"
                step="any"
                min="40"
                max="95"
                @input="recordCoalescedEdit('strip.frontOverlapPct')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.sideOverlap }}</label>
              <input
                v-model.number="mission.stripParams.sideOverlapPct"
                class="input mono"
                type="number"
                step="any"
                min="40"
                max="95"
                @input="recordCoalescedEdit('strip.sideOverlapPct')"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="divider" />
          <div class="field-group">
            <label class="field-label">{{ messages.right.shootMode }}</label>
            <select
              v-model="mission.stripParams.shootMode"
              class="select"
              data-testid="select-strip-shoot-mode"
              @change="recordDiscreteEdit(true)"
            >
              <option value="distance">{{ messages.right.shootDistance }}</option>
              <option value="time">{{ messages.right.shootTime }}</option>
            </select>
          </div>

          <div class="toggle-row">
            <span>{{ messages.right.hoverAtWaypoints }}</span>
            <button
              type="button"
              class="switch"
              role="switch"
              :aria-checked="Boolean(mission.stripParams.hoverAtWaypoints)"
              data-testid="toggle-strip-hover"
              @click="
                commitUndoSnapshot();
                mission.stripParams.hoverAtWaypoints = !mission.stripParams.hoverAtWaypoints;
                scheduleCompile(true);
              "
            />
          </div>
        </div>
      </template>

      <!-- MODE 4: FACADE -->
      <template v-else-if="mission.type === 'facade' && mission.facadeParams">
        <div class="section-card">
          <div class="section-title">{{ messages.right.paramsSection }}</div>
          <div class="btn-row" style="margin-bottom: 10px">
            <button
              type="button"
              class="btn btn-sm"
              :class="interactionTool === 'drawPolyline' ? 'btn-primary' : ''"
              data-testid="btn-draw-baseline"
              @click="toggleDrawingTool('drawPolyline')"
            >
              {{
                interactionTool === 'drawPolyline' ? messages.left.stopDraw : messages.right.drawBaseline
              }}
            </button>
            <button type="button" class="btn btn-sm" @click="applyDemoGeometryForActiveMode">
              {{ messages.right.demoFacade }}
            </button>
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.bottomHeight }}</label>
              <input
                v-model.number="mission.facadeParams.bottomHeightM"
                class="input mono"
                type="number"
                step="any"
                min="3"
                max="300"
                @input="recordCoalescedEdit('facade.bottomHeightM')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.topHeight }}</label>
              <input
                v-model.number="mission.facadeParams.topHeightM"
                class="input mono"
                type="number"
                step="any"
                min="6"
                max="400"
                @input="recordCoalescedEdit('facade.topHeightM')"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="field-group" style="margin-top: 8px">
            <div class="field-label">
              <span>{{ messages.right.standoffDistance }}</span>
              <span class="mono">{{ mission.facadeParams.standoffDistanceM }} m</span>
            </div>
            <input
              v-model.number="mission.facadeParams.standoffDistanceM"
              class="range-input"
              type="range"
              min="5"
              max="60"
              @input="recordCoalescedEdit('facade.standoffDistanceM')"
              @change="endCoalescedUndo"
            />
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.facadeOverlapH }}</label>
              <input
                v-model.number="mission.facadeParams.frontOverlapPct"
                class="input mono"
                type="number"
                step="any"
                min="40"
                max="90"
                @input="recordCoalescedEdit('facade.frontOverlapPct')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.facadeOverlapV }}</label>
              <input
                v-model.number="mission.facadeParams.sideOverlapPct"
                class="input mono"
                type="number"
                step="any"
                min="40"
                max="90"
                @input="recordCoalescedEdit('facade.sideOverlapPct')"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="field-row" style="margin-top: 8px">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.inclinationAngle }}</label>
              <input
                v-model.number="mission.facadeParams.inclinationDeg"
                class="input mono"
                type="number"
                step="any"
                min="-45"
                max="60"
                data-testid="input-facade-inclination"
                @input="recordCoalescedEdit('facade.inclinationDeg')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.extendEnds }}</label>
              <input
                class="input mono"
                type="number"
                step="any"
                min="0"
                max="100"
                data-testid="input-facade-extend"
                :value="mission.facadeParams.extendEndsM ?? 0"
                @input="
                  mission.facadeParams.extendEndsM = Math.max(
                    0,
                    Number(($event.target as HTMLInputElement).value) || 0,
                  );
                  recordCoalescedEdit('facade.extendEndsM');
                "
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="field-row" style="margin-top: 8px">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.offsetSide }}</label>
              <select
                v-model="mission.facadeParams.side"
                class="select"
                @change="recordDiscreteEdit(true)"
              >
                <option value="right">{{ messages.right.sideRight }}</option>
                <option value="left">{{ messages.right.sideLeft }}</option>
              </select>
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.scanPattern }}</label>
              <select
                v-model="mission.facadeParams.scanPattern"
                class="select"
                @change="recordDiscreteEdit(true)"
              >
                <option value="horizontal">{{ messages.right.patternHorizontal }}</option>
                <option value="vertical">{{ messages.right.patternVertical }}</option>
              </select>
            </div>
          </div>
        </div>
      </template>

      <!-- MODE 5: SOLID PRISM / CYLINDER ORBIT -->
      <template
        v-else-if="
          (mission.type === 'mappingPrism' || mission.type === 'mappingCylinder') &&
          mission.solidParams
        "
      >
        <div class="section-card">
          <div class="section-title">{{ messages.right.paramsSection }}</div>
          <div class="btn-row" style="margin-bottom: 10px">
            <button
              type="button"
              class="btn btn-sm"
              :class="interactionTool === 'pickCenter' ? 'btn-primary' : ''"
              @click="toggleSimpleMapTool('pickCenter')"
            >
              {{ messages.right.pickCenter }}
            </button>
            <button type="button" class="btn btn-sm" @click="applyDemoGeometryForActiveMode">
              {{ messages.right.demoTowerOrbit }}
            </button>
          </div>
          <button
            v-if="mission.type === 'mappingPrism'"
            type="button"
            class="btn btn-sm full-btn"
            style="margin-bottom: 10px"
            :class="interactionTool === 'drawPolygon' ? 'btn-primary' : ''"
            data-testid="btn-draw-prism-footprint"
            @click="toggleDrawingTool('drawPolygon')"
          >
            {{
              interactionTool === 'drawPolygon'
                ? messages.left.stopDraw
                : messages.right.drawFootprint
            }}
          </button>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.orbitRadius }}</label>
              <input
                v-model.number="mission.solidParams.radiusM"
                class="input mono"
                type="number"
                step="any"
                min="10"
                max="200"
                @input="recordCoalescedEdit('solid.radiusM')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.layerInterval }}</label>
              <input
                v-model.number="mission.solidParams.layerIntervalM"
                class="input mono"
                type="number"
                step="any"
                min="5"
                max="60"
                @input="recordCoalescedEdit('solid.layerIntervalM')"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="field-row" style="margin-top: 8px">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.bottomHeight }}</label>
              <input
                v-model.number="mission.solidParams.bottomHeightM"
                class="input mono"
                type="number"
                step="any"
                min="5"
                max="300"
                @input="recordCoalescedEdit('solid.bottomHeightM')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.topHeight }}</label>
              <input
                v-model.number="mission.solidParams.topHeightM"
                class="input mono"
                type="number"
                step="any"
                min="10"
                max="400"
                @input="recordCoalescedEdit('solid.topHeightM')"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="field-row" style="margin-top: 8px">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.standoffDistance }}</label>
              <input
                v-model.number="mission.solidParams.standoffDistanceM"
                class="input mono"
                type="number"
                step="any"
                min="5"
                max="80"
                @input="recordCoalescedEdit('solid.standoffDistanceM')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.pointsPerRing }}</label>
              <input
                v-model.number="mission.solidParams.sides"
                class="input mono"
                type="number"
                min="4"
                max="36"
                @input="recordCoalescedEdit('solid.sides')"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="toggle-row" style="margin-top: 6px">
            <span>{{ messages.right.clockwiseOrbit }}</span>
            <button
              type="button"
              class="switch"
              role="switch"
              :aria-checked="mission.solidParams.clockwise"
              @click="
                commitUndoSnapshot();
                mission.solidParams.clockwise = !mission.solidParams.clockwise;
                scheduleCompile(true);
              "
            />
          </div>

          <div class="toggle-row">
            <span>{{ messages.right.scanRoof }}</span>
            <button
              type="button"
              class="switch"
              role="switch"
              :aria-checked="mission.solidParams.includeTopCap"
              @click="
                commitUndoSnapshot();
                mission.solidParams.includeTopCap = !mission.solidParams.includeTopCap;
                scheduleCompile(true);
              "
            />
          </div>
        </div>
      </template>

      <!-- MODE 6: SURFACE ENVELOPE INSPECT -->
      <template v-else-if="mission.type === 'surfaceInspect' && mission.surfaceInspectParams">
        <div class="section-card">
          <div class="section-title">{{ messages.right.paramsSection }}</div>
          <div class="stack-btns" style="margin-bottom: 10px">
            <div class="btn-row">
              <button
                type="button"
                class="btn btn-sm"
                :class="interactionTool === 'drawPolygon' ? 'btn-primary' : ''"
                data-testid="btn-draw-building-footprint"
                @click="toggleDrawingTool('drawPolygon')"
              >
                {{
                  interactionTool === 'drawPolygon'
                    ? messages.left.stopDraw
                    : messages.right.drawBuildingFootprint
                }}
              </button>
              <button
                type="button"
                class="btn btn-sm"
                :class="interactionTool === 'sampleSurfacePoint' ? 'btn-primary' : ''"
                data-testid="btn-sample-surface"
                @click="toggleSimpleMapTool('sampleSurfacePoint')"
              >
                {{
                  interactionTool === 'sampleSurfacePoint'
                    ? messages.right.stopSampleSurface
                    : messages.right.sampleSurfaceBtn
                }}
              </button>
            </div>
            <div class="btn-row">
              <button type="button" class="btn btn-sm" @click="applyDemoGeometryForActiveMode">
                <AppIcon name="building" :size="12" />
                {{ messages.right.demoSurfaceVolume }}
              </button>
              <button type="button" class="btn btn-sm" @click="targetAllCampusVolumes">
                {{ messages.right.demoSurfaceAll }}
              </button>
            </div>
            <div
              v-if="(mission.surfaceInspectParams.samplePoints?.length ?? 0) > 0"
              class="sample-points-bar"
            >
              <span class="mono">
                {{ messages.right.sampledPointsCount }}:
                {{ mission.surfaceInspectParams.samplePoints?.length ?? 0 }}
              </span>
              <button
                type="button"
                class="btn btn-ghost btn-sm"
                data-testid="btn-clear-surface-samples"
                @click="clearSurfaceSamplePoints"
              >
                {{ messages.right.clearSurfaceSamples }}
              </button>
            </div>
          </div>

          <div
            v-if="mission.surfaceInspectParams.volumes[0]"
            class="field-row"
            style="margin-bottom: 8px"
          >
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.bottomHeight }}</label>
              <input
                v-model.number="mission.surfaceInspectParams.volumes[0].baseHeightM"
                class="input mono"
                type="number"
                step="any"
                min="2"
                max="300"
                @input="recordCoalescedEdit('surface.baseHeightM')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.topHeight }}</label>
              <input
                v-model.number="mission.surfaceInspectParams.volumes[0].topHeightM"
                class="input mono"
                type="number"
                step="any"
                min="6"
                max="450"
                @input="recordCoalescedEdit('surface.topHeightM')"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div
            v-if="mission.surfaceInspectParams.volumes[0]"
            class="toggle-row"
            style="margin-bottom: 8px"
          >
            <span>{{ messages.right.inspectRoof }}</span>
            <button
              type="button"
              class="switch"
              role="switch"
              :aria-checked="Boolean(mission.surfaceInspectParams.volumes[0].inspectRoof ?? true)"
              @click="
                commitUndoSnapshot();
                mission.surfaceInspectParams.volumes[0]!.inspectRoof =
                  !(mission.surfaceInspectParams.volumes[0]!.inspectRoof ?? true);
                scheduleCompile(true);
              "
            />
          </div>

          <div class="field-group">
            <div class="field-label">
              <span>{{ messages.right.inspectOffset }}</span>
              <span class="mono">{{ mission.surfaceInspectParams.standoffDistanceM }} m</span>
            </div>
            <input
              v-model.number="mission.surfaceInspectParams.standoffDistanceM"
              class="range-input"
              type="range"
              min="5"
              max="45"
              @input="recordCoalescedEdit('surface.standoffDistanceM')"
              @change="endCoalescedUndo"
            />
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.inspectSpacing }} (H)</label>
              <input
                v-model.number="mission.surfaceInspectParams.horizontalSpacingM"
                class="input mono"
                type="number"
                step="any"
                min="4"
                max="50"
                @input="recordCoalescedEdit('surface.horizontalSpacingM')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.inspectSpacing }} (V)</label>
              <input
                v-model.number="mission.surfaceInspectParams.verticalSpacingM"
                class="input mono"
                type="number"
                step="any"
                min="4"
                max="50"
                @input="recordCoalescedEdit('surface.verticalSpacingM')"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="toggle-row" style="margin-top: 6px">
            <span>{{ messages.right.orientedShootActions }}</span>
            <button
              type="button"
              class="switch"
              role="switch"
              :aria-checked="mission.surfaceInspectParams.useOrientedShoot"
              data-testid="toggle-surface-oriented"
              @click="
                commitUndoSnapshot();
                mission.surfaceInspectParams.useOrientedShoot =
                  !mission.surfaceInspectParams.useOrientedShoot;
                scheduleCompile(true);
              "
            />
          </div>
          <p class="param-hint" data-testid="surface-shoot-hint">
            {{
              mission.surfaceInspectParams.useOrientedShoot
                ? messages.right.surfaceShootHintOriented
                : messages.right.surfaceShootHintUniversal
            }}
          </p>
        </div>
      </template>

      <!-- MODE 7: AI TARGET DETECTION PATROL -->
      <template v-else-if="mission.type === 'targetDetection' && mission.patrolParams">
        <div class="section-card">
          <div class="section-title">{{ messages.right.paramsSection }}</div>
          <div class="field-group">
            <label class="field-label">{{ messages.right.patrolPattern }}</label>
            <select
              v-model="mission.patrolParams.mode"
              class="select"
              @change="onPatrolModeChange"
            >
              <option value="route">{{ messages.right.patrolModeRoute }}</option>
              <option value="area">{{ messages.right.patrolModeArea }}</option>
            </select>
          </div>
          <div class="btn-row" style="margin-bottom: 10px">
            <button
              type="button"
              class="btn btn-sm"
              :class="
                interactionTool ===
                (mission.patrolParams.mode === 'area' ? 'drawPolygon' : 'drawPolyline')
                  ? 'btn-primary'
                  : ''
              "
              @click="
                toggleDrawingTool(
                  mission.patrolParams.mode === 'area' ? 'drawPolygon' : 'drawPolyline',
                )
              "
            >
              {{
                interactionTool ===
                (mission.patrolParams.mode === 'area' ? 'drawPolygon' : 'drawPolyline')
                  ? messages.left.stopDraw
                  : messages.right.drawPatrol
              }}
            </button>
            <button type="button" class="btn btn-sm" @click="applyDemoGeometryForActiveMode">
              {{ messages.right.demoPatrol }}
            </button>
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.globalAlt }}</label>
              <input
                v-model.number="mission.patrolParams.altitudeM"
                class="input mono"
                type="number"
                step="any"
                min="15"
                max="200"
                @input="recordCoalescedEdit('patrol.altitudeM')"
                @change="endCoalescedUndo"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.hoverSeconds }}</label>
              <input
                v-model.number="mission.patrolParams.scanHoverSec"
                class="input mono"
                type="number"
                step="any"
                min="0"
                max="30"
                @input="recordCoalescedEdit('patrol.scanHoverSec')"
                @change="endCoalescedUndo"
              />
            </div>
          </div>

          <div class="field-group" style="margin-top: 8px">
            <label class="field-label">{{ messages.right.targetClasses }}</label>
            <div class="target-chips">
              <button
                v-for="t in PATROL_TARGETS"
                :key="t"
                type="button"
                class="target-chip"
                :class="{ active: mission.patrolParams.targetTypes.includes(t) }"
                @click="togglePatrolTarget(t)"
              >
                {{ patrolLabel(t) }}
              </button>
            </div>
          </div>
        </div>
      </template>

      <!-- SHARED BOUNDARY IMPORT & VERTEX FINE-TUNING CARD -->
      <div v-if="activeEditableVertices" class="section-card" data-testid="vertex-editor-card">
        <div class="section-title">
          <button
            type="button"
            class="vertex-toggle-head"
            @click="showVertexList = !showVertexList"
          >
            <span>{{ messages.right.vertexSection }}</span>
            <span class="badge badge-info mono">{{ activeEditableVertices.points.length }}</span>
          </button>
          <button
            type="button"
            class="btn btn-sm"
            data-testid="btn-inline-import-boundary"
            @click="boundaryFileInputRef?.click()"
          >
            <AppIcon name="upload" :size="11" />
            <span>{{ messages.right.importBoundaryInline }}</span>
          </button>
        </div>
        <p class="param-hint">{{ messages.right.vertexEditHint }}</p>
        <div v-if="showVertexList" class="vertex-list" data-testid="vertex-list">
          <div
            v-for="(pt, vIdx) in activeEditableVertices.points"
            :key="vIdx"
            class="vertex-row mono"
          >
            <span>#{{ vIdx + 1 }}</span>
            <span>{{ pt.lng.toFixed(5) }}°, {{ pt.lat.toFixed(5) }}°</span>
            <button
              type="button"
              class="chip-x"
              :disabled="activeEditableVertices.points.length <= activeEditableVertices.minCount"
              :title="messages.right.deleteWp"
              :aria-label="messages.right.deleteWp"
              @click="
                handleGuideVertexDelete(
                  activeEditableVertices.target,
                  vIdx,
                  activeEditableVertices.targetId,
                )
              "
            >
              ×
            </button>
          </div>
        </div>
      </div>
    </div>
  </aside>
</template>

<style scoped>
.right-inspector {
  width: var(--right-w);
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-surface);
  border-left: 1px solid var(--border-subtle);
  overflow: hidden;
  transition: width 0.2s ease, transform 0.2s ease;
}

.right-inspector:not(.open) {
  width: 0;
  border-left: none;
}

.inspector-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
}

.history-btns {
  display: inline-flex;
  gap: 2px;
}

.history-btn {
  height: 20px;
  min-width: 22px;
  padding: 0 5px;
  font-size: 13px;
}

.mode-badge-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.badge-pair {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.param-hint {
  margin: 3px 0 0 0;
  font-size: 11px;
  color: var(--text-secondary);
  line-height: 1.4;
}

.drone-mini {
  font-size: 10.5px;
  color: var(--text-muted);
}

.stack-btns {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.btn-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.btn-row > .btn {
  width: 100%;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.action-add-row {
  display: flex;
  gap: 6px;
}

.full-btn {
  width: 100%;
}

.wp-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 185px;
  overflow-y: auto;
}

.wp-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 7px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  cursor: pointer;
}

.wp-item.active {
  border-color: var(--border-accent);
  background: var(--accent-soft);
}

.wp-num {
  font-weight: 700;
  font-size: 11.5px;
  color: var(--accent);
}

.wp-coords {
  flex: 1;
  font-size: 11px;
  color: var(--text-secondary);
}

.wp-actions-mini {
  display: flex;
  align-items: center;
  gap: 1px;
}

.action-editor-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.action-card {
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
}

.action-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.action-card-title {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--accent);
}

.action-param-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 5px;
  font-size: 11px;
  color: var(--text-secondary);
}

.action-param-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  margin-top: 5px;
}

.action-param-grid label {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 10.5px;
  color: var(--text-secondary);
}

.input-mini {
  height: 24px;
  padding: 0 6px;
  font-size: 11px;
  max-width: 120px;
}

.action-param-grid .input-mini {
  max-width: none;
}

.target-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.chip-x {
  border: none;
  background: transparent;
  color: var(--text-secondary);
  padding: 0 4px;
  font-size: 14px;
  font-weight: 700;
}

.chip-x:hover {
  color: var(--danger);
}

.target-chip {
  padding: 4px 8px;
  border-radius: 999px;
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 500;
}

.target-chip.active {
  border-color: var(--border-accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.sample-points-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  font-size: 11px;
  color: var(--accent);
}

.vertex-toggle-head {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0;
  border: none;
  background: transparent;
  color: inherit;
  font: inherit;
  font-weight: 700;
  cursor: pointer;
}

.vertex-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 8px;
  max-height: 165px;
  overflow-y: auto;
}

.vertex-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 7px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  font-size: 11px;
  color: var(--text-secondary);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}

@media (max-width: 900px) {
  .right-inspector {
    position: fixed;
    top: var(--header-h);
    bottom: 0;
    right: 0;
    width: min(320px, 90vw);
    z-index: 38;
    box-shadow: var(--shadow-lg);
    transform: translateX(100%);
  }
  .right-inspector.open {
    width: min(320px, 90vw);
    transform: translateX(0);
  }
  .right-inspector:not(.open) {
    width: min(320px, 90vw);
    pointer-events: none;
  }
}
</style>
