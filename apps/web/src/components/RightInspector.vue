<script setup lang="ts">
import { ref } from 'vue';
import type {
  HeightMode,
  PatrolTargetType,
  WaypointActionType,
  WaypointTurnMode,
} from '@open-wayline/core';
import { messages } from '../i18n';
import {
  activeDrone,
  addWaypointAction,
  applyDemoGeometryForActiveMode,
  applyGsdToAreaAltitude,
  deleteWaypoint,
  droneCatalog,
  getSceneController,
  interactionTool,
  loadCampusSample,
  mission,
  removeWaypointAction,
  reorderWaypoint,
  rightDrawerOpen,
  scheduleCompile,
  selectWaypoint,
  selectedWaypointIndex,
  setTool,
  switchMissionMode,
  targetAllCampusVolumes,
  updateWaypointAt,
} from '../store/studioStore';
import AppIcon from './AppIcon.vue';

const newActionType = ref<WaypointActionType>('takePhoto');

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

function toggleMapTool(tool: 'addWaypoint' | 'drawPolygon' | 'drawPolyline' | 'pickCenter'): void {
  if (interactionTool.value === tool) {
    setTool('select');
    return;
  }
  setTool(tool);
  if (window.innerWidth <= 900) {
    rightDrawerOpen.value = false;
  }
}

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
  getSceneController()?.flyToPoint({ lng: wp.lng, lat: wp.lat, alt: wp.alt }, 95);
}

function clearWaypoints(): void {
  mission.value.waypoints = [];
  selectedWaypointIndex.value = null;
  scheduleCompile(true);
}

function actionLabel(type: WaypointActionType, act?: { zoomRatio?: number; hoverTimeSec?: number; gimbalPitchDeg?: number; aircraftHeadingDeg?: number }): string {
  const map = messages.value.right.actionTypes as Record<string, string>;
  const base = map[type] ?? type;
  if (!act) return base;
  if (type === 'zoom' && act.zoomRatio) return `${base} ${act.zoomRatio}×`;
  if (type === 'hover' && act.hoverTimeSec) return `${base} ${act.hoverTimeSec}s`;
  if (type === 'gimbalRotate' && act.gimbalPitchDeg !== undefined) return `${base} ${act.gimbalPitchDeg}°`;
  if (type === 'rotateYaw' && act.aircraftHeadingDeg !== undefined) return `${base} ${act.aircraftHeadingDeg}°`;
  return base;
}

function patrolLabel(target: PatrolTargetType): string {
  const map: Record<PatrolTargetType, string> = {
    person: messages.value.right.targetLabels.person,
    vehicle: messages.value.right.targetLabels.vehicle,
    boat: messages.value.right.targetLabels.vessel,
    fire: messages.value.right.targetLabels.fire_smoke,
    smoke: 'Smoke',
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
    aria-label="Mission Parameter Inspector"
  >
    <div class="inspector-scroll">
      <!-- Mission Identity -->
      <div class="section-card">
        <div class="field-group" style="margin-bottom: 6px">
          <label class="field-label">{{ messages.right.missionName }}</label>
          <input
            v-model="mission.name"
            class="input"
            type="text"
            data-testid="input-mission-name"
            @input="scheduleCompile()"
          />
        </div>
        <div class="mode-badge-line">
          <span class="badge badge-info">{{ messages.modes[mission.type] }}</span>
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
            @change="scheduleCompile(true)"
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
            @change="scheduleCompile(true)"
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
              step="0.5"
              @input="scheduleCompile()"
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
              step="1"
              @input="scheduleCompile()"
            />
          </div>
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
              @click="toggleMapTool('addWaypoint')"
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
              <span class="wp-coords mono">{{ wp.alt.toFixed(1) }}m · {{ wp.actions.length }}a</span>
              <div class="wp-actions-mini" @click.stop>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon btn-sm"
                  :disabled="idx === 0"
                  :title="messages.right.moveUp"
                  @click="reorderWaypoint(idx, -1)"
                >
                  <AppIcon name="chevronUp" :size="12" />
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon btn-sm"
                  :disabled="idx === mission.waypoints.length - 1"
                  :title="messages.right.moveDown"
                  @click="reorderWaypoint(idx, 1)"
                >
                  <AppIcon name="chevronDown" :size="12" />
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon btn-sm"
                  :title="messages.right.focusWp"
                  @click="flyToWaypoint(idx)"
                >
                  <AppIcon name="target" :size="12" />
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon btn-sm"
                  :title="messages.right.deleteWp"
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
          v-if="
            selectedWaypointIndex !== null &&
            mission.waypoints[selectedWaypointIndex]
          "
          class="section-card"
          data-testid="selected-waypoint-editor"
        >
          <div class="section-title">
            <span>{{ messages.right.selectedWaypoint }} #{{ selectedWaypointIndex + 1 }}</span>
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.altitude }}</label>
              <input
                class="input mono"
                type="number"
                min="2"
                max="500"
                step="1"
                :value="mission.waypoints[selectedWaypointIndex]!.alt"
                @input="
                  updateWaypointAt(selectedWaypointIndex, {
                    alt: Number(($event.target as HTMLInputElement).value),
                  })
                "
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.speed }}</label>
              <input
                class="input mono"
                type="number"
                min="1"
                max="20"
                step="0.5"
                :value="
                  mission.waypoints[selectedWaypointIndex]!.speedMs ??
                  mission.config.globalSpeedMs
                "
                @input="
                  updateWaypointAt(selectedWaypointIndex, {
                    speedMs: Number(($event.target as HTMLInputElement).value),
                  })
                "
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
                step="5"
                :value="mission.waypoints[selectedWaypointIndex]!.headingDeg ?? 0"
                @input="
                  updateWaypointAt(selectedWaypointIndex, {
                    headingDeg: Number(($event.target as HTMLInputElement).value),
                  })
                "
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.gimbal }}</label>
              <input
                class="input mono"
                type="number"
                min="-90"
                max="35"
                step="5"
                :value="mission.waypoints[selectedWaypointIndex]!.gimbalPitchDeg ?? -25"
                @input="
                  updateWaypointAt(selectedWaypointIndex, {
                    gimbalPitchDeg: Number(($event.target as HTMLInputElement).value),
                  })
                "
              />
            </div>
          </div>

          <div class="field-group" style="margin-top: 8px">
            <label class="field-label">{{ messages.right.turnMode }}</label>
            <select
              class="select"
              :value="mission.waypoints[selectedWaypointIndex]!.turnMode ?? TURN_MODES[0]"
              @change="
                updateWaypointAt(selectedWaypointIndex, {
                  turnMode: ($event.target as HTMLSelectElement).value as WaypointTurnMode,
                })
              "
            >
              <option v-for="tm in TURN_MODES" :key="tm" :value="tm">{{ tm }}</option>
            </select>
          </div>

          <div class="divider" />
          <div class="section-title">{{ messages.right.actions }}</div>
          <div class="action-chips">
            <div
              v-for="act in mission.waypoints[selectedWaypointIndex]!.actions"
              :key="act.id"
              class="action-chip"
            >
              <span>{{ actionLabel(act.type, act) }}</span>
              <button
                type="button"
                class="chip-x"
                @click="removeWaypointAction(selectedWaypointIndex, act.id)"
              >
                ×
              </button>
            </div>
          </div>
          <div class="action-add-row" style="margin-top: 6px">
            <select v-model="newActionType" class="select" style="flex: 1">
              <option v-for="at in ACTION_TYPES" :key="at" :value="at">
                {{ actionLabel(at) }}
              </option>
            </select>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              style="flex: 0 0 34px"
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
              @click="toggleMapTool('drawPolygon')"
            >
              {{ messages.right.drawPolygon }}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              @click="applyDemoGeometryForActiveMode"
            >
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
              @input="scheduleCompile()"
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
            />
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.frontOverlap }}</label>
              <input
                v-model.number="mission.areaParams.frontOverlapPct"
                class="input mono"
                type="number"
                min="30"
                max="95"
                @input="scheduleCompile()"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.sideOverlap }}</label>
              <input
                v-model.number="mission.areaParams.sideOverlapPct"
                class="input mono"
                type="number"
                min="30"
                max="95"
                @input="scheduleCompile()"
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
                min="0"
                max="359"
                @input="scheduleCompile()"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.margin }}</label>
              <input
                v-model.number="mission.areaParams.marginM"
                class="input mono"
                type="number"
                min="0"
                max="100"
                @input="scheduleCompile()"
              />
            </div>
          </div>

          <div class="divider" />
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
              min="-85"
              max="-20"
              @input="scheduleCompile()"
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
                mission.areaParams.elevationOptimize = !mission.areaParams.elevationOptimize;
                scheduleCompile();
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
              @click="toggleMapTool('drawPolyline')"
            >
              {{ messages.right.drawPolyline }}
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
              @input="scheduleCompile()"
            />
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.leftWidth }}</label>
              <input
                v-model.number="mission.stripParams.leftExtendM"
                class="input mono"
                type="number"
                min="5"
                max="300"
                @input="scheduleCompile()"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.rightWidth }}</label>
              <input
                v-model.number="mission.stripParams.rightExtendM"
                class="input mono"
                type="number"
                min="5"
                max="300"
                @input="scheduleCompile()"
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
              step="20"
              @input="scheduleCompile()"
            />
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.frontOverlap }}</label>
              <input
                v-model.number="mission.stripParams.frontOverlapPct"
                class="input mono"
                type="number"
                min="40"
                max="95"
                @input="scheduleCompile()"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.sideOverlap }}</label>
              <input
                v-model.number="mission.stripParams.sideOverlapPct"
                class="input mono"
                type="number"
                min="40"
                max="95"
                @input="scheduleCompile()"
              />
            </div>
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
              @click="toggleMapTool('drawPolyline')"
            >
              {{ messages.right.drawBaseline }}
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
                min="3"
                max="300"
                @input="scheduleCompile()"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.topHeight }}</label>
              <input
                v-model.number="mission.facadeParams.topHeightM"
                class="input mono"
                type="number"
                min="6"
                max="400"
                @input="scheduleCompile()"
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
              @input="scheduleCompile()"
            />
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.facadeOverlapH }}</label>
              <input
                v-model.number="mission.facadeParams.frontOverlapPct"
                class="input mono"
                type="number"
                min="40"
                max="90"
                @input="scheduleCompile()"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.facadeOverlapV }}</label>
              <input
                v-model.number="mission.facadeParams.sideOverlapPct"
                class="input mono"
                type="number"
                min="40"
                max="90"
                @input="scheduleCompile()"
              />
            </div>
          </div>

          <div class="field-row" style="margin-top: 8px">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">Offset Side</label>
              <select
                v-model="mission.facadeParams.side"
                class="select"
                @change="scheduleCompile()"
              >
                <option value="right">Right (Outward)</option>
                <option value="left">Left</option>
              </select>
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">Pattern</label>
              <select
                v-model="mission.facadeParams.scanPattern"
                class="select"
                @change="scheduleCompile()"
              >
                <option value="horizontal">Horizontal</option>
                <option value="vertical">Vertical</option>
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
              @click="toggleMapTool('pickCenter')"
            >
              {{ messages.right.pickCenter }}
            </button>
            <button type="button" class="btn btn-sm" @click="applyDemoGeometryForActiveMode">
              {{ messages.right.demoTowerOrbit }}
            </button>
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.orbitRadius }}</label>
              <input
                v-model.number="mission.solidParams.radiusM"
                class="input mono"
                type="number"
                min="10"
                max="200"
                @input="scheduleCompile()"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.layerInterval }}</label>
              <input
                v-model.number="mission.solidParams.layerIntervalM"
                class="input mono"
                type="number"
                min="5"
                max="60"
                @input="scheduleCompile()"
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
                min="5"
                max="300"
                @input="scheduleCompile()"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.topHeight }}</label>
              <input
                v-model.number="mission.solidParams.topHeightM"
                class="input mono"
                type="number"
                min="10"
                max="400"
                @input="scheduleCompile()"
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
                min="5"
                max="80"
                @input="scheduleCompile()"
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
                @input="scheduleCompile()"
              />
            </div>
          </div>

          <div class="toggle-row" style="margin-top: 6px">
            <span>Clockwise Orbit</span>
            <button
              type="button"
              class="switch"
              role="switch"
              :aria-checked="mission.solidParams.clockwise"
              @click="
                mission.solidParams.clockwise = !mission.solidParams.clockwise;
                scheduleCompile();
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
                mission.solidParams.includeTopCap = !mission.solidParams.includeTopCap;
                scheduleCompile();
              "
            />
          </div>
        </div>
      </template>

      <!-- MODE 6: SURFACE ENVELOPE INSPECT -->
      <template v-else-if="mission.type === 'surfaceInspect' && mission.surfaceInspectParams">
        <div class="section-card">
          <div class="section-title">{{ messages.right.paramsSection }}</div>
          <div class="btn-row" style="margin-bottom: 10px">
            <button
              type="button"
              class="btn btn-sm"
              @click="applyDemoGeometryForActiveMode"
            >
              <AppIcon name="building" :size="12" />
              Main Tower
            </button>
            <button
              type="button"
              class="btn btn-sm"
              @click="targetAllCampusVolumes"
            >
              Tower + Lab
            </button>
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
              @input="scheduleCompile()"
            />
          </div>

          <div class="field-row">
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.inspectSpacing }} (H)</label>
              <input
                v-model.number="mission.surfaceInspectParams.horizontalSpacingM"
                class="input mono"
                type="number"
                min="4"
                max="50"
                @input="scheduleCompile()"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.inspectSpacing }} (V)</label>
              <input
                v-model.number="mission.surfaceInspectParams.verticalSpacingM"
                class="input mono"
                type="number"
                min="4"
                max="50"
                @input="scheduleCompile()"
              />
            </div>
          </div>

          <div class="toggle-row" style="margin-top: 6px">
            <span>Oriented Shoot Actions</span>
            <button
              type="button"
              class="switch"
              role="switch"
              :aria-checked="mission.surfaceInspectParams.useOrientedShoot"
              @click="
                mission.surfaceInspectParams.useOrientedShoot =
                  !mission.surfaceInspectParams.useOrientedShoot;
                scheduleCompile();
              "
            />
          </div>
        </div>
      </template>

      <!-- MODE 7: AI TARGET DETECTION PATROL -->
      <template v-else-if="mission.type === 'targetDetection' && mission.patrolParams">
        <div class="section-card">
          <div class="section-title">{{ messages.right.paramsSection }}</div>
          <div class="field-group">
            <label class="field-label">Patrol Pattern</label>
            <select
              v-model="mission.patrolParams.mode"
              class="select"
              @change="scheduleCompile()"
            >
              <option value="route">Perimeter Route</option>
              <option value="area">Area Sweep Grid</option>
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
                toggleMapTool(mission.patrolParams.mode === 'area' ? 'drawPolygon' : 'drawPolyline')
              "
            >
              {{ messages.right.drawPatrol }}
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
                min="15"
                max="200"
                @input="scheduleCompile()"
              />
            </div>
            <div class="field-group" style="margin-bottom: 0">
              <label class="field-label">{{ messages.right.hoverSeconds }}</label>
              <input
                v-model.number="mission.patrolParams.scanHoverSec"
                class="input mono"
                type="number"
                min="0"
                max="30"
                @input="scheduleCompile()"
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

.mode-badge-line {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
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

.action-chips,
.target-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.action-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 7px;
  border-radius: 999px;
  background: var(--accent-soft);
  border: 1px solid var(--border-accent);
  color: var(--accent);
  font-size: 11px;
  font-weight: 500;
}

.chip-x {
  border: none;
  background: transparent;
  color: inherit;
  padding: 0 2px;
  font-weight: 700;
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
