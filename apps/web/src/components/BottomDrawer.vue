<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { SafetyDomain, SafetyIssue } from '@open-wayline/core';
import {
  ELEV_SAMPLE_STRIDE,
  PACKED_ELEVATION_PROFILE_SYMBOL,
} from '@open-wayline/worker';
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

const TABLE_ROW_H = 28;
const TABLE_HEADER_H = 28;
const TABLE_VIEWPORT_H = 176;
const TABLE_OVERSCAN = 6;
const MAX_PROFILE_BUCKETS = 180;
const MAX_PROFILE_MARKERS = 92;

const drawerBodyRef = ref<HTMLElement | null>(null);
const tableScrollTop = ref(0);

const safety = computed(() => compiled.value?.safety ?? null);

interface ElevationProfileView {
  readonly length: number;
  distanceAt(i: number): number;
  groundAltAt(i: number): number;
  aglAt(i: number): number;
  waypointIndexAt(i: number): number | undefined;
}

const profileView = computed<ElevationProfileView>(() => {
  const stats = compiled.value?.stats;
  if (!stats) {
    return {
      length: 0,
      distanceAt: () => 0,
      groundAltAt: () => 0,
      aglAt: () => 0,
      waypointIndexAt: () => undefined,
    };
  }
  const packed = (stats as unknown as Record<symbol, Float64Array | undefined>)[
    PACKED_ELEVATION_PROFILE_SYMBOL
  ];
  if (packed instanceof Float64Array) {
    const len = packed.length / ELEV_SAMPLE_STRIDE;
    return {
      length: len,
      distanceAt: (i) => packed[i * ELEV_SAMPLE_STRIDE]!,
      groundAltAt: (i) => packed[i * ELEV_SAMPLE_STRIDE + 5]!,
      aglAt: (i) => packed[i * ELEV_SAMPLE_STRIDE + 6]!,
      waypointIndexAt: (i) => {
        const w = packed[i * ELEV_SAMPLE_STRIDE + 7]!;
        return Number.isNaN(w) ? undefined : w;
      },
    };
  }
  const arr = stats.elevationProfile ?? [];
  return {
    length: arr.length,
    distanceAt: (i) => arr[i]!.distanceM,
    groundAltAt: (i) => arr[i]!.groundAltM,
    aglAt: (i) => arr[i]!.aglM,
    waypointIndexAt: (i) => arr[i]!.waypointIndex,
  };
});

const localizedIssues = computed(() => {
  const issues = safety.value?.issues ?? [];
  return issues.map((issue) => ({
    raw: issue,
    text: localizeSafetyIssue(issue, locale.value),
  }));
});

function onDrawerScroll(ev: Event): void {
  if (bottomTab.value !== 'table') return;
  tableScrollTop.value = (ev.target as HTMLElement).scrollTop;
}

watch(bottomTab, (tab) => {
  if (tab === 'table') {
    tableScrollTop.value = drawerBodyRef.value?.scrollTop ?? 0;
  }
});

watch(
  () => activeWaypoints.value.length,
  (len) => {
    const maxScroll = Math.max(0, len * TABLE_ROW_H - TABLE_VIEWPORT_H + TABLE_HEADER_H);
    if (tableScrollTop.value > maxScroll) {
      tableScrollTop.value = maxScroll;
      if (drawerBodyRef.value && bottomTab.value === 'table') {
        drawerBodyRef.value.scrollTop = maxScroll;
      }
    }
  },
);

watch(selectedWaypointIndex, (idx) => {
  if (idx === null || !bottomDrawerOpen.value || bottomTab.value !== 'table') return;
  void nextTick(() => {
    const el = drawerBodyRef.value;
    if (!el) return;
    const rowTop = idx * TABLE_ROW_H;
    const rowBottom = rowTop + TABLE_ROW_H;
    const viewTop = el.scrollTop;
    const viewBottom = viewTop + Math.max(TABLE_ROW_H, el.clientHeight - TABLE_HEADER_H);
    if (rowTop < viewTop) {
      el.scrollTop = rowTop;
      tableScrollTop.value = rowTop;
    } else if (rowBottom > viewBottom) {
      const nextTop = Math.max(0, rowBottom - Math.max(TABLE_ROW_H, el.clientHeight - TABLE_HEADER_H));
      el.scrollTop = nextTop;
      tableScrollTop.value = nextTop;
    }
  });
});

const virtualTableWindow = computed(() => {
  const list = activeWaypoints.value;
  const total = list.length;
  const startIdx = Math.max(0, Math.floor(tableScrollTop.value / TABLE_ROW_H) - TABLE_OVERSCAN);
  const visibleCount = Math.ceil(TABLE_VIEWPORT_H / TABLE_ROW_H) + TABLE_OVERSCAN * 2;
  const endIdx = Math.min(total, startIdx + visibleCount);
  const rows = new Array<{ wp: (typeof list)[number]; idx: number }>(Math.max(0, endIdx - startIdx));
  for (let i = startIdx; i < endIdx; i += 1) {
    rows[i - startIdx] = { wp: list[i]!, idx: i };
  }
  return {
    topSpacerPx: startIdx * TABLE_ROW_H,
    bottomSpacerPx: Math.max(0, (total - endIdx) * TABLE_ROW_H),
    rows,
  };
});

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
        {
          lng: wp.lng,
          lat: wp.lat,
          alt: getWaypointVisualAlt(wp, mission.value.config.heightMode),
        },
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
      {
        lng: wp.lng,
        lat: wp.lat,
        alt: getWaypointVisualAlt(wp, mission.value.config.heightMode),
      },
      95,
    );
  }
}

interface ProfileMarker {
  index: number;
  x: number;
  y: number;
  alt: number;
  agl: number;
}

// Bucket-decimated SVG Elevation Profile geometry (reads transferred SoA Float64Array directly with 0 object allocations!).
const chartBaseGeometry = computed(() => {
  const pv = profileView.value;
  const len = pv.length;
  if (len === 0) {
    return null;
  }

  const W = 760;
  const H = 132;
  const padL = 44;
  const padR = 16;
  const padT = 14;
  const padB = 22;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const maxDist = Math.max(1, pv.distanceAt(len - 1));
  let minY = Infinity;
  let maxY = -Infinity;
  let peakMsl = -Infinity;

  const wpSampleIndices: number[] = [];
  for (let i = 0; i < len; i += 1) {
    const g = pv.groundAltAt(i);
    const f = g + pv.aglAt(i);
    if (g < minY) minY = g;
    if (f < minY) minY = f;
    if (g > maxY) maxY = g;
    if (f > maxY) maxY = f;
    if (f > peakMsl) peakMsl = f;
    if (pv.waypointIndexAt(i) !== undefined) {
      wpSampleIndices.push(i);
    }
  }

  minY = Math.min(0, Math.floor(minY - 5));
  maxY = Math.ceil(maxY + 12);
  const spanY = Math.max(10, maxY - minY);

  const mapX = (dist: number) => padL + (dist / maxDist) * plotW;
  const mapY = (alt: number) => padT + plotH - ((alt - minY) / spanY) * plotH;

  // Decimate polyline samples via min/max envelope buckets when len > MAX_PROFILE_BUCKETS * 2
  const chosenIndices: number[] = [];
  if (len <= MAX_PROFILE_BUCKETS * 2) {
    for (let i = 0; i < len; i += 1) {
      chosenIndices.push(i);
    }
  } else {
    chosenIndices.push(0);
    const bucketSize = len / MAX_PROFILE_BUCKETS;
    for (let b = 0; b < MAX_PROFILE_BUCKETS; b += 1) {
      const start = Math.max(1, Math.floor(b * bucketSize));
      const end = Math.min(len - 1, Math.floor((b + 1) * bucketSize));
      if (start >= end) {
        if (start < len - 1) chosenIndices.push(start);
        continue;
      }
      let minIdx = start;
      let maxIdx = start;
      let minVal = pv.groundAltAt(start);
      let maxVal = minVal + pv.aglAt(start);
      for (let i = start + 1; i < end; i += 1) {
        const g = pv.groundAltAt(i);
        const f = g + pv.aglAt(i);
        if (g < minVal) {
          minVal = g;
          minIdx = i;
        }
        if (f > maxVal) {
          maxVal = f;
          maxIdx = i;
        }
      }
      if (minIdx === maxIdx) {
        chosenIndices.push(minIdx);
      } else if (minIdx < maxIdx) {
        chosenIndices.push(minIdx, maxIdx);
      } else {
        chosenIndices.push(maxIdx, minIdx);
      }
    }
    chosenIndices.push(len - 1);
  }

  const flightCoords = new Array<string>(chosenIndices.length);
  const groundCoords = new Array<string>(chosenIndices.length);
  for (let k = 0; k < chosenIndices.length; k += 1) {
    const idx = chosenIndices[k]!;
    const g = pv.groundAltAt(idx);
    const xStr = mapX(pv.distanceAt(idx)).toFixed(1);
    flightCoords[k] = `${xStr},${mapY(g + pv.aglAt(idx)).toFixed(1)}`;
    groundCoords[k] = `${xStr},${mapY(g).toFixed(1)}`;
  }

  const flightLine = flightCoords.join(' ');
  const groundLine = groundCoords.join(' ');
  const groundArea = `${padL},${padT + plotH} ${groundLine} ${(padL + plotW).toFixed(1)},${padT + plotH}`;

  // Build O(1) lookup table for selected waypoint marker + strided visible markers (<= MAX_PROFILE_MARKERS)
  const markerByWpIndex = new Map<number, ProfileMarker>();
  const baseMarkers: ProfileMarker[] = [];
  const baseMarkerWpSet = new Set<number>();

  const toMarkerAt = (sampleIdx: number): ProfileMarker => {
    const g = pv.groundAltAt(sampleIdx);
    const agl = pv.aglAt(sampleIdx);
    const msl = g + agl;
    return {
      index: pv.waypointIndexAt(sampleIdx)!,
      x: mapX(pv.distanceAt(sampleIdx)),
      y: mapY(msl),
      alt: msl,
      agl,
    };
  };

  for (let i = 0; i < wpSampleIndices.length; i += 1) {
    const sIdx = wpSampleIndices[i]!;
    markerByWpIndex.set(pv.waypointIndexAt(sIdx)!, toMarkerAt(sIdx));
  }

  const wpLen = wpSampleIndices.length;
  if (wpLen <= MAX_PROFILE_MARKERS) {
    for (let i = 0; i < wpLen; i += 1) {
      const wpIdx = pv.waypointIndexAt(wpSampleIndices[i]!)!;
      const m = markerByWpIndex.get(wpIdx)!;
      baseMarkers.push(m);
      baseMarkerWpSet.add(wpIdx);
    }
  } else {
    const stride = Math.ceil(wpLen / (MAX_PROFILE_MARKERS - 2));
    for (let i = 0; i < wpLen; i += stride) {
      const wpIdx = pv.waypointIndexAt(wpSampleIndices[i]!)!;
      if (!baseMarkerWpSet.has(wpIdx)) {
        baseMarkers.push(markerByWpIndex.get(wpIdx)!);
        baseMarkerWpSet.add(wpIdx);
      }
    }
    const lastWpIdx = pv.waypointIndexAt(wpSampleIndices[wpLen - 1]!)!;
    if (!baseMarkerWpSet.has(lastWpIdx)) {
      baseMarkers.push(markerByWpIndex.get(lastWpIdx)!);
      baseMarkerWpSet.add(lastWpIdx);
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
    baseMarkers,
    baseMarkerWpSet,
    markerByWpIndex,
    wpSampleIndices,
    yTicks,
  };
});

// Ensures the currently selected waypoint dot is ALWAYS rendered even when between strided markers
const extraSelectedMarker = computed<ProfileMarker | null>(() => {
  const geom = chartBaseGeometry.value;
  const sel = selectedWaypointIndex.value;
  if (!geom || sel === null || geom.baseMarkerWpSet.has(sel)) return null;
  return geom.markerByWpIndex.get(sel) ?? null;
});

function onProfileSvgClick(ev: MouseEvent): void {
  const geom = chartBaseGeometry.value;
  const pv = profileView.value;
  if (!geom || geom.wpSampleIndices.length === 0) return;
  const svg = ev.currentTarget as SVGSVGElement | null;
  if (!svg) return;
  const rect = svg.getBoundingClientRect();
  if (rect.width <= 0) return;
  const svgX = ((ev.clientX - rect.left) / rect.width) * geom.W;
  const ratio = Math.max(0, Math.min(1, (svgX - geom.padL) / geom.plotW));
  const targetDist = ratio * geom.maxDist;

  // Binary search nearest waypoint sample along distanceM
  const wpSamples = geom.wpSampleIndices;
  let lo = 0;
  let hi = wpSamples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pv.distanceAt(wpSamples[mid]!) < targetDist) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  let bestSampleIdx = wpSamples[lo]!;
  if (lo > 0) {
    const prevSampleIdx = wpSamples[lo - 1]!;
    if (
      Math.abs(pv.distanceAt(prevSampleIdx) - targetDist) <
      Math.abs(pv.distanceAt(bestSampleIdx) - targetDist)
    ) {
      bestSampleIdx = prevSampleIdx;
    }
  }
  const wpIndex = pv.waypointIndexAt(bestSampleIdx);
  if (typeof wpIndex === 'number') {
    flyToCompiledWp(wpIndex);
  }
}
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
    <div
      v-if="bottomDrawerOpen"
      ref="drawerBodyRef"
      class="drawer-body"
      :class="{ 'is-table': bottomTab === 'table' }"
      @scroll.passive="onDrawerScroll"
    >
      <!-- SAFETY TAB -->
      <div v-if="bottomTab === 'safety'" class="safety-panel" data-testid="safety-issues-panel">
        <div v-if="!safety || localizedIssues.length === 0" class="safety-empty">
          <AppIcon name="check" :size="16" />
          <span>{{ messages.bottom.noIssues }}</span>
        </div>
        <div v-else class="issue-list">
          <div
            v-for="item in localizedIssues"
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
          <span v-if="compiled && chartBaseGeometry" class="legend-stat mono">
            {{ messages.bottom.aglMin }}: {{ compiled.stats.minAglM.toFixed(1) }}m ·
            {{ messages.bottom.maxAlt }}: {{ chartBaseGeometry.peakMsl.toFixed(1) }}m
          </span>
        </div>

        <svg
          v-if="chartBaseGeometry"
          :viewBox="`0 0 ${chartBaseGeometry.W} ${chartBaseGeometry.H}`"
          class="profile-svg"
          preserveAspectRatio="none"
          @click="onProfileSvgClick"
        >
          <g v-for="tick in chartBaseGeometry.yTicks" :key="tick.val">
            <line
              :x1="chartBaseGeometry.padL"
              :x2="chartBaseGeometry.padL + chartBaseGeometry.plotW"
              :y1="tick.y"
              :y2="tick.y"
              class="grid-line"
            />
            <text :x="chartBaseGeometry.padL - 6" :y="tick.y + 3" class="axis-text" text-anchor="end">
              {{ tick.val }}m
            </text>
          </g>

          <polygon :points="chartBaseGeometry.groundArea" class="ground-fill" />
          <polyline :points="chartBaseGeometry.groundLine" class="ground-stroke" />
          <polyline :points="chartBaseGeometry.flightLine" class="flight-stroke" />

          <circle
            v-for="m in chartBaseGeometry.baseMarkers"
            :key="m.index"
            :cx="m.x"
            :cy="m.y"
            :r="selectedWaypointIndex === m.index ? 5 : 3.2"
            :class="selectedWaypointIndex === m.index ? 'wp-dot-selected' : 'wp-dot'"
            @click.stop="flyToCompiledWp(m.index)"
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

          <circle
            v-if="extraSelectedMarker"
            :cx="extraSelectedMarker.x"
            :cy="extraSelectedMarker.y"
            :r="5"
            class="wp-dot-selected"
            @click.stop="flyToCompiledWp(extraSelectedMarker.index)"
          >
            <title>
              {{
                messages.bottom.profilePointTooltip
                  .replace('{index}', String(extraSelectedMarker.index + 1))
                  .replace('{msl}', extraSelectedMarker.alt.toFixed(1))
                  .replace('{agl}', extraSelectedMarker.agl.toFixed(1))
              }}
            </title>
          </circle>

          <text
            :x="chartBaseGeometry.padL + chartBaseGeometry.plotW"
            :y="chartBaseGeometry.H - 4"
            class="axis-text"
            text-anchor="end"
          >
            {{ chartBaseGeometry.maxDist.toFixed(0) }} m
          </text>
        </svg>
      </div>

      <!-- VIRTUALIZED COMPILED WAYPOINTS TABLE -->
      <div v-else-if="bottomTab === 'table'" class="table-panel">
        <table class="wp-table">
          <colgroup>
            <col class="col-idx" />
            <col class="col-coord" />
            <col class="col-alt" />
            <col class="col-speed" />
            <col class="col-yaw" />
            <col class="col-gimbal" />
            <col class="col-actions" />
          </colgroup>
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
              v-if="virtualTableWindow.topSpacerPx > 0"
              class="spacer-row"
              aria-hidden="true"
            >
              <td colspan="7" :style="{ height: `${virtualTableWindow.topSpacerPx}px` }" />
            </tr>
            <tr
              v-for="row in virtualTableWindow.rows"
              :key="row.wp.id + '-' + row.idx"
              :class="{ selected: selectedWaypointIndex === row.idx }"
              @click="flyToCompiledWp(row.idx)"
            >
              <td class="mono">#{{ row.idx + 1 }}</td>
              <td class="mono">{{ row.wp.lng.toFixed(6) }}, {{ row.wp.lat.toFixed(6) }}</td>
              <td class="mono">{{ row.wp.alt.toFixed(1) }}</td>
              <td class="mono">{{ (row.wp.speedMs ?? 0).toFixed(1) }} m/s</td>
              <td class="mono">{{ Math.round(row.wp.headingDeg ?? 0) }}°</td>
              <td class="mono">{{ Math.round(row.wp.gimbalPitchDeg ?? 0) }}°</td>
              <td class="mono">{{ row.wp.actions.length }}</td>
            </tr>
            <tr
              v-if="virtualTableWindow.bottomSpacerPx > 0"
              class="spacer-row"
              aria-hidden="true"
            >
              <td colspan="7" :style="{ height: `${virtualTableWindow.bottomSpacerPx}px` }" />
            </tr>
          </tbody>
        </table>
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

.drawer-body.is-table {
  padding: 0 12px;
}

.table-panel {
  box-sizing: border-box;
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
  cursor: crosshair;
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
  min-width: 560px;
  table-layout: fixed;
  border-collapse: separate;
  border-spacing: 0;
  font-size: 11.5px;
}

.wp-table col.col-idx {
  width: 10%;
}

.wp-table col.col-coord {
  width: 34%;
}

.wp-table col.col-alt {
  width: 12%;
}

.wp-table col.col-speed {
  width: 13%;
}

.wp-table col.col-yaw {
  width: 10%;
}

.wp-table col.col-gimbal {
  width: 10%;
}

.wp-table col.col-actions {
  width: 11%;
}

.wp-table th {
  text-align: left;
  height: 28px;
  padding: 0 8px;
  color: var(--text-secondary);
  border-bottom: 1px solid var(--border-subtle);
  position: sticky;
  top: 0;
  z-index: 2;
  background: var(--bg-surface);
  box-sizing: border-box;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.wp-table td {
  height: 28px;
  padding: 0 8px;
  border-bottom: 1px solid var(--border-subtle);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  box-sizing: border-box;
}

.wp-table tbody tr {
  height: 28px;
  cursor: pointer;
}

.wp-table tbody tr.spacer-row {
  height: auto;
  cursor: default;
  pointer-events: none;
}

.wp-table tbody tr.spacer-row:hover {
  background: transparent;
}

.wp-table tbody tr.spacer-row td {
  padding: 0;
  border-bottom: none;
  height: auto;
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
