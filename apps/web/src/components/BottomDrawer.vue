<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { SafetyDomain, SafetyIssue } from '@open-wayline/core';
import { locale, messages } from '../i18n';
import { localizeSafetyIssue } from '../i18n/safetyI18n';
import {
  activeWaypoints,
  bottomDrawerOpen,
  bottomTab,
  compiled,
  getSceneController,
  mission,
  selectWaypoint,
  selectedWaypointIndex,
  type BottomTab,
} from '../store/studioStore';
import { getWaypointVisualAlt } from '../cesium/sceneController';
import AppIcon from './AppIcon.vue';

const DOMAINS: SafetyDomain[] = [
  'ALTITUDE_LIMIT',
  'TERRAIN_CLEARANCE',
  'SHUTTER_MOTION_BLUR',
  'GIMBAL_LIMIT',
  'NFZ_CONFLICT',
  'BATTERY_ENDURANCE',
];

const MAX_VISIBLE_ISSUES = 100;
const MAX_VISIBLE_TABLE_ROWS = 200;

const showAllIssues = ref(false);
const showAllTableRows = ref(false);

watch(
  () => mission.value.id,
  () => {
    showAllIssues.value = false;
    showAllTableRows.value = false;
  },
);

const safety = computed(() => compiled.value?.safety ?? null);
const profile = computed(() => compiled.value?.stats.elevationProfile ?? []);

const localizedIssues = computed(() => {
  const issues = safety.value?.issues ?? [];
  return issues.map((issue) => ({
    raw: issue,
    text: localizeSafetyIssue(issue, locale.value),
  }));
});

const visibleIssues = computed(() =>
  showAllIssues.value
    ? localizedIssues.value
    : localizedIssues.value.slice(0, MAX_VISIBLE_ISSUES),
);

const visibleWaypoints = computed(() =>
  showAllTableRows.value
    ? activeWaypoints.value
    : activeWaypoints.value.slice(0, MAX_VISIBLE_TABLE_ROWS),
);

function openTab(tab: BottomTab): void {
  if (bottomTab.value === tab && bottomDrawerOpen.value) {
    bottomDrawerOpen.value = false;
    return;
  }
  bottomTab.value = tab;
  bottomDrawerOpen.value = true;
}

function flyToIssue(issue: SafetyIssue): void {
  if (typeof issue.waypointIndex === 'number') {
    selectWaypoint(issue.waypointIndex);
    const wp = activeWaypoints.value[issue.waypointIndex];
    if (wp) {
      getSceneController()?.flyToPoint(
        { lng: wp.lng, lat: wp.lat, alt: getWaypointVisualAlt(wp, mission.value.config.heightMode) },
        95,
      );
      return;
    }
  }
  if (issue.position) {
    getSceneController()?.flyToPoint(issue.position, 110);
  }
}

function flyToCompiledWp(index: number): void {
  selectWaypoint(index);
  const wp = activeWaypoints.value[index];
  if (wp) {
    getSceneController()?.flyToPoint(
      { lng: wp.lng, lat: wp.lat, alt: getWaypointVisualAlt(wp, mission.value.config.heightMode) },
      95,
    );
  }
}

// Interactive SVG Elevation Profile geometry on a unified MSL vertical datum:
// Always plots `groundAltM + aglM` against `groundAltM` so AGL & terrain-following curves
// visibly track undulating DEM ground terrain on the same Y-axis.
const chartGeometry = computed(() => {
  const pts = profile.value;
  const W = 760;
  const H = 132;
  const padL = 44;
  const padR = 16;
  const padT = 14;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  if (pts.length === 0) {
    return null;
  }

  const maxDist = Math.max(1, pts[pts.length - 1]!.distanceM);
  let minY = Infinity;
  let maxY = -Infinity;
  let peakMsl = -Infinity;

  const displayFlights = pts.map((p) => p.groundAltM + p.aglM);
  for (let i = 0; i < pts.length; i += 1) {
    const g = pts[i]!.groundAltM;
    const f = displayFlights[i]!;
    minY = Math.min(minY, g, f);
    maxY = Math.max(maxY, g, f);
    peakMsl = Math.max(peakMsl, f);
  }
  minY = Math.min(0, Math.floor(minY - 5));
  maxY = Math.ceil(maxY + 12);
  const spanY = Math.max(10, maxY - minY);

  const mapX = (dist: number) => padL + (dist / maxDist) * plotW;
  const mapY = (alt: number) => padT + plotH - ((alt - minY) / spanY) * plotH;

  const flightLine = pts
    .map((p, i) => `${mapX(p.distanceM).toFixed(1)},${mapY(displayFlights[i]!).toFixed(1)}`)
    .join(' ');
  const groundLine = pts
    .map((p) => `${mapX(p.distanceM).toFixed(1)},${mapY(p.groundAltM).toFixed(1)}`)
    .join(' ');
  const groundArea = `${padL},${padT + plotH} ${groundLine} ${(padL + plotW).toFixed(1)},${padT + plotH}`;

  const wpMarkers: Array<{ index: number; x: number; y: number; alt: number; agl: number }> = [];
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i]!;
    if (typeof p.waypointIndex === 'number') {
      wpMarkers.push({
        index: p.waypointIndex,
        x: mapX(p.distanceM),
        y: mapY(displayFlights[i]!),
        alt: displayFlights[i]!,
        agl: p.aglM,
      });
    }
  }

  const yTicks = [minY, Math.round((minY + maxY) / 2), maxY].map((val) => ({
    val,
    y: mapY(val),
  }));

  return {
    W,
    H,
    padL,
    padT,
    plotW,
    plotH,
    maxDist,
    peakMsl,
    flightLine,
    groundLine,
    groundArea,
    wpMarkers,
    yTicks,
  };
});
</script>

<template>
  <section
    class="bottom-drawer"
    :class="{ expanded: bottomDrawerOpen }"
    data-testid="bottom-drawer"
    :aria-label="messages.bottom.regionAria"
  >
    <!-- Always-visible slim diagnostic strip -->
    <div class="drawer-bar">
      <div class="bar-left">
        <button
          type="button"
          class="safety-pill"
          :class="
            !safety
              ? 'badge-info'
              : safety.errorCount > 0
                ? 'badge-error'
                : safety.warningCount > 0
                  ? 'badge-warn'
                  : 'badge-pass'
          "
          data-testid="safety-status-pill"
          @click="openTab('safety')"
        >
          <AppIcon
            :name="!safety || safety.errorCount === 0 ? 'shield' : 'alert'"
            :size="13"
          />
          <span v-if="!safety">...</span>
          <span v-else-if="safety.errorCount > 0">
            {{ safety.errorCount }} {{ messages.bottom.statusError }}
          </span>
          <span v-else-if="safety.warningCount > 0">
            {{ safety.warningCount }} {{ messages.bottom.statusWarn }}
          </span>
          <span v-else>{{ messages.bottom.statusPass }}</span>
        </button>

        <div v-if="safety" class="domain-dots">
          <span
            v-for="d in DOMAINS"
            :key="d"
            class="domain-chip mono"
            :class="`st-${safety.domainStatus[d]}`"
            :title="`${messages.bottom.domains[d]}: ${messages.bottom.domainStatusLabel[safety.domainStatus[d]]}`"
          >
            {{ messages.bottom.domainShort[d] }}
          </span>
        </div>
      </div>

      <div class="bar-tabs">
        <button
          type="button"
          class="bar-tab"
          :class="{ active: bottomDrawerOpen && bottomTab === 'safety' }"
          data-testid="bottom-tab-safety"
          @click="openTab('safety')"
        >
          <span class="tab-full">{{ messages.bottom.tabSafety }}</span>
          <span class="tab-short">{{ messages.bottom.tabSafetyShort }}</span>
        </button>
        <button
          type="button"
          class="bar-tab"
          :class="{ active: bottomDrawerOpen && bottomTab === 'profile' }"
          data-testid="bottom-tab-profile"
          @click="openTab('profile')"
        >
          <span class="tab-full">{{ messages.bottom.tabProfile }}</span>
          <span class="tab-short">{{ messages.bottom.tabProfileShort }}</span>
        </button>
        <button
          type="button"
          class="bar-tab"
          :class="{ active: bottomDrawerOpen && bottomTab === 'table' }"
          data-testid="bottom-tab-table"
          @click="openTab('table')"
        >
          <span class="tab-full">{{ messages.bottom.tabTable }} ({{ activeWaypoints.length }})</span>
          <span class="tab-short">{{ messages.bottom.tabTableShort }} ({{ activeWaypoints.length }})</span>
        </button>
        <button
          type="button"
          class="btn btn-ghost btn-icon btn-sm"
          :title="messages.bottom.collapse"
          :aria-label="messages.bottom.collapse"
          data-testid="btn-toggle-bottom"
          @click="bottomDrawerOpen = !bottomDrawerOpen"
        >
          <AppIcon :name="bottomDrawerOpen ? 'chevronDown' : 'chevronUp'" :size="14" />
        </button>
      </div>
    </div>

    <!-- Expandable Detail Panel -->
    <div v-if="bottomDrawerOpen" class="drawer-body">
      <!-- SAFETY TAB -->
      <div v-if="bottomTab === 'safety'" class="safety-panel" data-testid="safety-issues-panel">
        <div v-if="!safety || localizedIssues.length === 0" class="safety-empty">
          <AppIcon name="check" :size="16" />
          <span>{{ messages.bottom.noIssues }}</span>
        </div>
        <div v-else class="issue-list">
          <div
            v-for="item in visibleIssues"
            :key="item.raw.id"
            class="issue-row"
            :class="`sev-${item.raw.severity}`"
            data-testid="safety-issue-item"
          >
            <div class="issue-main">
              <span class="badge" :class="item.raw.severity === 'error' ? 'badge-error' : 'badge-warn'">
                {{ item.text.domainLabel }}
              </span>
              <strong>{{ item.text.title }}</strong>
              <span class="issue-msg">{{ item.text.message }}</span>
            </div>
            <button
              v-if="typeof item.raw.waypointIndex === 'number' || item.raw.position"
              type="button"
              class="btn btn-sm"
              @click="flyToIssue(item.raw)"
            >
              <AppIcon name="target" :size="12" />
              {{ messages.bottom.flyToIssue }}
              <span v-if="typeof item.raw.waypointIndex === 'number'" class="mono">
                #{{ item.raw.waypointIndex + 1 }}
              </span>
            </button>
          </div>
          <button
            v-if="localizedIssues.length > MAX_VISIBLE_ISSUES"
            type="button"
            class="btn btn-sm"
            style="align-self: center; margin-top: 4px"
            @click="showAllIssues = !showAllIssues"
          >
            {{
              showAllIssues
                ? messages.bottom.showLessRows
                : messages.bottom.showAllRows.replace('{total}', String(localizedIssues.length))
            }}
          </button>
        </div>
      </div>

      <!-- ELEVATION PROFILE SVG CHART -->
      <div v-else-if="bottomTab === 'profile'" class="profile-panel" data-testid="elevation-profile-chart">
        <div class="profile-legend">
          <span class="legend-item">
            <i class="dot-flight" /> {{ messages.bottom.flightProfileLegend }}
          </span>
          <span class="legend-item">
            <i class="dot-ground" /> {{ messages.bottom.groundProfileLegend }}
          </span>
          <span v-if="compiled && chartGeometry" class="legend-stat mono">
            {{ messages.bottom.aglMin }}: {{ compiled.stats.minAglM.toFixed(1) }}m ·
            {{ messages.bottom.maxAlt }}: {{ chartGeometry.peakMsl.toFixed(1) }}m
          </span>
        </div>

        <svg
          v-if="chartGeometry"
          :viewBox="`0 0 ${chartGeometry.W} ${chartGeometry.H}`"
          class="profile-svg"
          preserveAspectRatio="none"
        >
          <g v-for="tick in chartGeometry.yTicks" :key="tick.val">
            <line
              :x1="chartGeometry.padL"
              :x2="chartGeometry.padL + chartGeometry.plotW"
              :y1="tick.y"
              :y2="tick.y"
              class="grid-line"
            />
            <text :x="chartGeometry.padL - 6" :y="tick.y + 3" class="axis-text" text-anchor="end">
              {{ tick.val }}m
            </text>
          </g>

          <polygon :points="chartGeometry.groundArea" class="ground-fill" />
          <polyline :points="chartGeometry.groundLine" class="ground-stroke" />
          <polyline :points="chartGeometry.flightLine" class="flight-stroke" />

          <circle
            v-for="m in chartGeometry.wpMarkers"
            :key="m.index"
            :cx="m.x"
            :cy="m.y"
            :r="selectedWaypointIndex === m.index ? 5 : 3.2"
            :class="selectedWaypointIndex === m.index ? 'wp-dot-selected' : 'wp-dot'"
            @click="flyToCompiledWp(m.index)"
          >
            <title>
              {{
                messages.bottom.profilePointTooltip
                  .replace('{index}', String(m.index + 1))
                  .replace('{msl}', m.alt.toFixed(1))
                  .replace('{agl}', m.agl.toFixed(1))
              }}
            </title>
          </circle>

          <text
            :x="chartGeometry.padL + chartGeometry.plotW"
            :y="chartGeometry.H - 4"
            class="axis-text"
            text-anchor="end"
          >
            {{ chartGeometry.maxDist.toFixed(0) }} m
          </text>
        </svg>
      </div>

      <!-- COMPILED WAYPOINTS TABLE -->
      <div v-else-if="bottomTab === 'table'" class="table-panel">
        <table class="wp-table">
          <thead>
            <tr>
              <th>{{ messages.bottom.colIndex }}</th>
              <th>{{ messages.bottom.colCoord }}</th>
              <th>{{ messages.bottom.colAlt }}</th>
              <th>{{ messages.bottom.colSpeed }}</th>
              <th>{{ messages.bottom.colYaw }}</th>
              <th>{{ messages.bottom.colGimbal }}</th>
              <th>{{ messages.bottom.colActions }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="(wp, idx) in visibleWaypoints"
              :key="wp.id + '-' + idx"
              :class="{ selected: selectedWaypointIndex === idx }"
              @click="flyToCompiledWp(idx)"
            >
              <td class="mono">#{{ idx + 1 }}</td>
              <td class="mono">{{ wp.lng.toFixed(6) }}, {{ wp.lat.toFixed(6) }}</td>
              <td class="mono">{{ wp.alt.toFixed(1) }}</td>
              <td class="mono">{{ (wp.speedMs ?? 0).toFixed(1) }} m/s</td>
              <td class="mono">{{ Math.round(wp.headingDeg ?? 0) }}°</td>
              <td class="mono">{{ Math.round(wp.gimbalPitchDeg ?? 0) }}°</td>
              <td class="mono">{{ wp.actions.length }}</td>
            </tr>
          </tbody>
        </table>
        <div
          v-if="activeWaypoints.length > MAX_VISIBLE_TABLE_ROWS"
          style="display: flex; justify-content: center; padding: 8px 0"
        >
          <button
            type="button"
            class="btn btn-sm"
            @click="showAllTableRows = !showAllTableRows"
          >
            {{
              showAllTableRows
                ? messages.bottom.showLessRows
                : messages.bottom.showAllRows.replace('{total}', String(activeWaypoints.length))
            }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.bottom-drawer {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-surface);
  border-top: 1px solid var(--border-subtle);
  z-index: 20;
  container-type: inline-size;
}

.tab-short {
  display: none;
}

.drawer-bar {
  height: 36px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 0 8px;
  background: var(--bg-elevated);
  overflow: hidden;
}

.bar-left,
.bar-tabs {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.bar-left {
  flex-shrink: 1;
  overflow: hidden;
}

.bar-tabs {
  flex-shrink: 0;
}

.safety-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px;
  border-radius: 999px;
  border: none;
  font-size: 11px;
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 100%;
}

.domain-dots {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.domain-chip {
  font-size: 10px;
  font-weight: 700;
  padding: 2px 5px;
  border-radius: 4px;
}

.domain-chip.st-pass {
  background: var(--success-soft);
  color: var(--success);
}

.domain-chip.st-warning {
  background: var(--warning-soft);
  color: var(--warning);
}

.domain-chip.st-error {
  background: var(--danger-soft);
  color: var(--danger);
}

.bar-tab {
  height: 26px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 600;
  white-space: nowrap;
}

.bar-tab:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.bar-tab.active {
  color: var(--accent);
  background: var(--accent-soft);
  border-color: var(--border-accent);
}

.drawer-body {
  height: 176px;
  overflow-y: auto;
  padding: 8px 12px;
  border-top: 1px solid var(--border-subtle);
}

.safety-empty {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px;
  border-radius: var(--radius-md);
  background: var(--success-soft);
  color: var(--success);
  font-weight: 500;
}

.issue-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.issue-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 7px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
}

.issue-row.sev-error {
  border-color: rgba(239, 68, 68, 0.45);
}

.issue-row.sev-warning {
  border-color: rgba(245, 158, 11, 0.4);
}

.issue-main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  font-size: 12px;
}

.issue-msg {
  color: var(--text-secondary);
}

.profile-panel {
  display: flex;
  flex-direction: column;
  height: 100%;
  gap: 4px;
}

.profile-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  font-size: 11px;
  color: var(--text-secondary);
}

.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.dot-flight,
.dot-ground {
  width: 10px;
  height: 3px;
  border-radius: 2px;
  display: inline-block;
}

.dot-flight {
  background: var(--accent);
}

.dot-ground {
  background: var(--success);
}

.legend-stat {
  margin-left: auto;
  color: var(--text-primary);
}

.profile-svg {
  width: 100%;
  flex: 1;
  min-height: 115px;
}

.grid-line {
  stroke: var(--border-subtle);
  stroke-dasharray: 3 3;
}

.axis-text {
  fill: var(--text-muted);
  font-size: 10px;
  font-family: var(--font-mono);
}

.ground-fill {
  fill: var(--success-soft);
}

.ground-stroke {
  fill: none;
  stroke: var(--success);
  stroke-width: 1.6;
}

.flight-stroke {
  fill: none;
  stroke: var(--accent);
  stroke-width: 2.3;
}

.wp-dot {
  fill: var(--accent);
  stroke: var(--bg-surface);
  stroke-width: 1.2;
  cursor: pointer;
}

.wp-dot-selected {
  fill: var(--warning);
  stroke: #ffffff;
  stroke-width: 1.5;
  cursor: pointer;
}

.wp-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 11.5px;
}

.wp-table th {
  text-align: left;
  padding: 5px 8px;
  color: var(--text-secondary);
  border-bottom: 1px solid var(--border-subtle);
  position: sticky;
  top: 0;
  background: var(--bg-surface);
}

.wp-table td {
  padding: 5px 8px;
  border-bottom: 1px solid var(--border-subtle);
}

.wp-table tbody tr {
  cursor: pointer;
}

.wp-table tbody tr:hover {
  background: var(--bg-hover);
}

.wp-table tbody tr.selected {
  background: var(--accent-soft);
}

/* Container queries MUST sit AFTER base declarations so CSS cascade applies cleanly! */
@container (max-width: 820px) {
  .domain-dots {
    display: none;
  }
}

@container (max-width: 640px) {
  .tab-full {
    display: none;
  }
  .tab-short {
    display: inline;
  }
  .bar-tab {
    padding: 0 6px;
    font-size: 11px;
  }
  .bar-tabs {
    gap: 3px;
  }
}

@container (max-width: 430px) {
  .drawer-bar {
    padding: 0 5px;
    gap: 4px;
  }
  .safety-pill {
    padding: 0 6px;
    font-size: 10px;
    max-width: 132px;
  }
  .bar-tab {
    padding: 0 5px;
    font-size: 10.5px;
  }
}
</style>
