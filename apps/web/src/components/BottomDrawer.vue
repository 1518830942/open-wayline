<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { SafetyDomain, SafetyIssue } from '@open-wayline/core';
import { ELEV_SAMPLE_STRIDE, PACKED_ELEVATION_PROFILE_SYMBOL } from '@open-wayline/worker';
import { locale, messages } from '../i18n';
import { localizeSafetyIssue } from '../i18n/safetyI18n';
import {
  activeWaypoints, bottomDrawerOpen, bottomTab, compiled, getSceneController,
  mission, selectWaypoint, selectedWaypointIndex, type BottomTab,
} from '../store/studioStore';
import { getWaypointVisualAlt } from '../cesium/sceneController';
import AppIcon from './AppIcon.vue';

const DOMAINS: SafetyDomain[] = [
  'ALTITUDE_LIMIT', 'TERRAIN_CLEARANCE', 'SHUTTER_MOTION_BLUR',
  'GIMBAL_LIMIT', 'NFZ_CONFLICT', 'BATTERY_ENDURANCE',
];
const BOTTOM_TABS: ReadonlyArray<{
  id: BottomTab;
  fullKey: 'tabSafety' | 'tabProfile' | 'tabTable';
  shortKey: 'tabSafetyShort' | 'tabProfileShort' | 'tabTableShort';
}> = [
  { id: 'safety', fullKey: 'tabSafety', shortKey: 'tabSafetyShort' },
  { id: 'profile', fullKey: 'tabProfile', shortKey: 'tabProfileShort' },
  { id: 'table', fullKey: 'tabTable', shortKey: 'tabTableShort' },
];
const TABLE_COLS: ReadonlyArray<{
  cls: string;
  key: 'colIndex' | 'colCoord' | 'colAlt' | 'colSpeed' | 'colYaw' | 'colGimbal' | 'colActions';
}> = [
  { cls: 'col-idx', key: 'colIndex' }, { cls: 'col-coord', key: 'colCoord' },
  { cls: 'col-alt', key: 'colAlt' }, { cls: 'col-speed', key: 'colSpeed' },
  { cls: 'col-yaw', key: 'colYaw' }, { cls: 'col-gimbal', key: 'colGimbal' },
  { cls: 'col-actions', key: 'colActions' },
];

const TABLE_ROW_H = 28, TABLE_HEADER_H = 28, TABLE_VIEWPORT_H = 176, TABLE_OVERSCAN = 6;
const MAX_PROFILE_BUCKETS = 180, MAX_PROFILE_MARKERS = 92;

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
interface ProfileMarker { index: number; x: number; y: number; alt: number; agl: number; }

const EMPTY_PROFILE: ElevationProfileView = {
  length: 0, distanceAt: () => 0, groundAltAt: () => 0, aglAt: () => 0, waypointIndexAt: () => undefined,
};

// Direct zero-allocation view over transferred SoA Float64Array (or legacy array fallback).
const profileView = computed<ElevationProfileView>(() => {
  const stats = compiled.value?.stats;
  if (!stats) return EMPTY_PROFILE;
  const packed = (stats as unknown as Record<symbol, Float64Array | undefined>)[PACKED_ELEVATION_PROFILE_SYMBOL];
  if (packed instanceof Float64Array) {
    return {
      length: packed.length / ELEV_SAMPLE_STRIDE,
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

const localizedIssues = computed(() =>
  (safety.value?.issues ?? []).map((raw) => ({ raw, text: localizeSafetyIssue(raw, locale.value) })),
);

const safetyPillClass = computed(() =>
  !safety.value
    ? 'badge-info'
    : safety.value.errorCount > 0
      ? 'badge-error'
      : safety.value.warningCount > 0
        ? 'badge-warn'
        : 'badge-pass',
);

function onDrawerScroll(ev: Event): void {
  if (bottomTab.value === 'table') tableScrollTop.value = (ev.target as HTMLElement).scrollTop;
}

watch(bottomTab, (tab) => { if (tab === 'table') tableScrollTop.value = drawerBodyRef.value?.scrollTop ?? 0; });

watch(() => activeWaypoints.value.length, (len) => {
  const maxScroll = Math.max(0, len * TABLE_ROW_H - TABLE_VIEWPORT_H + TABLE_HEADER_H);
  if (tableScrollTop.value > maxScroll) {
    tableScrollTop.value = maxScroll;
    if (drawerBodyRef.value && bottomTab.value === 'table') drawerBodyRef.value.scrollTop = maxScroll;
  }
});

watch(selectedWaypointIndex, (idx) => {
  if (idx === null || !bottomDrawerOpen.value || bottomTab.value !== 'table') return;
  void nextTick(() => {
    const el = drawerBodyRef.value;
    if (!el) return;
    const rowTop = idx * TABLE_ROW_H;
    const viewH = Math.max(TABLE_ROW_H, el.clientHeight - TABLE_HEADER_H);
    if (rowTop < el.scrollTop) el.scrollTop = tableScrollTop.value = rowTop;
    else if (rowTop + TABLE_ROW_H > el.scrollTop + viewH) {
      el.scrollTop = tableScrollTop.value = Math.max(0, rowTop + TABLE_ROW_H - viewH);
    }
  });
});

const virtualTableWindow = computed(() => {
  const list = activeWaypoints.value, total = list.length;
  const start = Math.max(0, Math.floor(tableScrollTop.value / TABLE_ROW_H) - TABLE_OVERSCAN);
  const end = Math.min(total, start + Math.ceil(TABLE_VIEWPORT_H / TABLE_ROW_H) + TABLE_OVERSCAN * 2);
  const rows = new Array<{ wp: (typeof list)[number]; idx: number }>(Math.max(0, end - start));
  for (let i = start; i < end; i += 1) rows[i - start] = { wp: list[i]!, idx: i };
  return { topSpacerPx: start * TABLE_ROW_H, bottomSpacerPx: Math.max(0, (total - end) * TABLE_ROW_H), rows };
});

function openTab(tab: BottomTab): void {
  if (bottomTab.value === tab && bottomDrawerOpen.value) { bottomDrawerOpen.value = false; return; }
  bottomTab.value = tab;
  bottomDrawerOpen.value = true;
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

function flyToIssue(issue: SafetyIssue): void {
  if (typeof issue.waypointIndex === 'number' && activeWaypoints.value[issue.waypointIndex]) {
    flyToCompiledWp(issue.waypointIndex);
  } else if (issue.position) {
    getSceneController()?.flyToPoint(issue.position, 110);
  }
}

// Bucket-decimated SVG elevation profile built directly from typed-array samples.
const chartBaseGeometry = computed(() => {
  const pv = profileView.value, len = pv.length;
  if (len === 0) return null;
  const W = 760, H = 132, padL = 44, padR = 16, padT = 14, padB = 22;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const maxDist = Math.max(1, pv.distanceAt(len - 1));
  let minY = Infinity, maxY = -Infinity, peakMsl = -Infinity;
  const wpSampleIndices: number[] = [];

  for (let i = 0; i < len; i += 1) {
    const g = pv.groundAltAt(i), f = g + pv.aglAt(i);
    if (g < minY) minY = g;
    if (f < minY) minY = f;
    if (g > maxY) maxY = g;
    if (f > maxY) maxY = f;
    if (f > peakMsl) peakMsl = f;
    if (pv.waypointIndexAt(i) !== undefined) wpSampleIndices.push(i);
  }

  minY = Math.min(0, Math.floor(minY - 5));
  maxY = Math.ceil(maxY + 12);
  const spanY = Math.max(10, maxY - minY);
  const mapX = (d: number) => padL + (d / maxDist) * plotW;
  const mapY = (a: number) => padT + plotH - ((a - minY) / spanY) * plotH;

  const chosen: number[] = [];
  if (len <= MAX_PROFILE_BUCKETS * 2) {
    for (let i = 0; i < len; i += 1) chosen.push(i);
  } else {
    chosen.push(0);
    const step = len / MAX_PROFILE_BUCKETS;
    for (let b = 0; b < MAX_PROFILE_BUCKETS; b += 1) {
      const s = Math.max(1, Math.floor(b * step)), e = Math.min(len - 1, Math.floor((b + 1) * step));
      if (s >= e) { if (s < len - 1) chosen.push(s); continue; }
      let minIdx = s, maxIdx = s, minV = pv.groundAltAt(s), maxV = minV + pv.aglAt(s);
      for (let i = s + 1; i < e; i += 1) {
        const g = pv.groundAltAt(i), f = g + pv.aglAt(i);
        if (g < minV) { minV = g; minIdx = i; }
        if (f > maxV) { maxV = f; maxIdx = i; }
      }
      if (minIdx === maxIdx) chosen.push(minIdx);
      else chosen.push(Math.min(minIdx, maxIdx), Math.max(minIdx, maxIdx));
    }
    chosen.push(len - 1);
  }

  const flightCoords = new Array<string>(chosen.length);
  const groundCoords = new Array<string>(chosen.length);
  for (let k = 0; k < chosen.length; k += 1) {
    const idx = chosen[k]!, g = pv.groundAltAt(idx), xStr = mapX(pv.distanceAt(idx)).toFixed(1);
    flightCoords[k] = `${xStr},${mapY(g + pv.aglAt(idx)).toFixed(1)}`;
    groundCoords[k] = `${xStr},${mapY(g).toFixed(1)}`;
  }

  const flightLine = flightCoords.join(' '), groundLine = groundCoords.join(' ');
  const groundArea = `${padL},${padT + plotH} ${groundLine} ${(padL + plotW).toFixed(1)},${padT + plotH}`;
  const markerByWpIndex = new Map<number, ProfileMarker>();
  const baseMarkers: ProfileMarker[] = [];
  const baseMarkerWpSet = new Set<number>();

  for (const sIdx of wpSampleIndices) {
    const g = pv.groundAltAt(sIdx), agl = pv.aglAt(sIdx), msl = g + agl, wpIdx = pv.waypointIndexAt(sIdx)!;
    markerByWpIndex.set(wpIdx, { index: wpIdx, x: mapX(pv.distanceAt(sIdx)), y: mapY(msl), alt: msl, agl });
  }
  const pushMarker = (sIdx: number) => {
    const wpIdx = pv.waypointIndexAt(sIdx)!;
    if (!baseMarkerWpSet.has(wpIdx)) { baseMarkers.push(markerByWpIndex.get(wpIdx)!); baseMarkerWpSet.add(wpIdx); }
  };
  const wpLen = wpSampleIndices.length;
  const stride = wpLen <= MAX_PROFILE_MARKERS ? 1 : Math.ceil(wpLen / (MAX_PROFILE_MARKERS - 2));
  for (let i = 0; i < wpLen; i += stride) pushMarker(wpSampleIndices[i]!);
  if (wpLen > 0) pushMarker(wpSampleIndices[wpLen - 1]!);

  const yTicks = [minY, Math.round((minY + maxY) / 2), maxY].map((val) => ({ val, y: mapY(val) }));
  return {
    W, H, padL, plotW, maxDist, peakMsl, flightLine, groundLine, groundArea,
    baseMarkers, baseMarkerWpSet, markerByWpIndex, wpSampleIndices, yTicks,
  };
});

const renderedMarkers = computed<ProfileMarker[]>(() => {
  const geom = chartBaseGeometry.value;
  if (!geom) return [];
  const sel = selectedWaypointIndex.value;
  if (sel === null || geom.baseMarkerWpSet.has(sel)) return geom.baseMarkers;
  const extra = geom.markerByWpIndex.get(sel);
  return extra ? [...geom.baseMarkers, extra] : geom.baseMarkers;
});

const profileTooltip = (m: ProfileMarker): string =>
  messages.value.bottom.profilePointTooltip
    .replace('{index}', String(m.index + 1))
    .replace('{msl}', m.alt.toFixed(1))
    .replace('{agl}', m.agl.toFixed(1));

function onProfileSvgClick(ev: MouseEvent): void {
  const geom = chartBaseGeometry.value, pv = profileView.value;
  if (!geom || geom.wpSampleIndices.length === 0) return;
  const rect = (ev.currentTarget as SVGSVGElement | null)?.getBoundingClientRect();
  if (!rect || rect.width <= 0) return;
  const svgX = ((ev.clientX - rect.left) / rect.width) * geom.W;
  const targetDist = Math.max(0, Math.min(1, (svgX - geom.padL) / geom.plotW)) * geom.maxDist;
  const wpSamples = geom.wpSampleIndices;
  let lo = 0, hi = wpSamples.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (pv.distanceAt(wpSamples[mid]!) < targetDist) lo = mid + 1;
    else hi = mid;
  }
  let best = wpSamples[lo]!;
  if (lo > 0 && Math.abs(pv.distanceAt(wpSamples[lo - 1]!) - targetDist) < Math.abs(pv.distanceAt(best) - targetDist)) {
    best = wpSamples[lo - 1]!;
  }
  const wpIndex = pv.waypointIndexAt(best);
  if (typeof wpIndex === 'number') flyToCompiledWp(wpIndex);
}
</script>

<template>
  <section
    class="bottom-drawer" :class="{ expanded: bottomDrawerOpen }"
    data-testid="bottom-drawer" :aria-label="messages.bottom.regionAria"
  >
    <div class="drawer-bar">
      <div class="bar-left">
        <button type="button" class="safety-pill" :class="safetyPillClass" data-testid="safety-status-pill" @click="openTab('safety')">
          <AppIcon :name="!safety || safety.errorCount === 0 ? 'shield' : 'alert'" :size="13" />
          <span v-if="!safety">...</span>
          <span v-else-if="safety.errorCount > 0">{{ safety.errorCount }} {{ messages.bottom.statusError }}</span>
          <span v-else-if="safety.warningCount > 0">{{ safety.warningCount }} {{ messages.bottom.statusWarn }}</span>
          <span v-else>{{ messages.bottom.statusPass }}</span>
        </button>
        <div v-if="safety" class="domain-dots">
          <span
            v-for="d in DOMAINS" :key="d" class="domain-chip mono"
            :class="`st-${safety.domainStatus[d]}`"
            :title="`${messages.bottom.domains[d]}: ${messages.bottom.domainStatusLabel[safety.domainStatus[d]]}`"
          >
            {{ messages.bottom.domainShort[d] }}
          </span>
        </div>
      </div>

      <div class="bar-tabs">
        <button
          v-for="t in BOTTOM_TABS" :key="t.id" type="button" class="bar-tab"
          :class="{ active: bottomDrawerOpen && bottomTab === t.id }"
          :data-testid="`bottom-tab-${t.id}`" @click="openTab(t.id)"
        >
          <span class="tab-full">{{ messages.bottom[t.fullKey] }}<template v-if="t.id === 'table'"> ({{ activeWaypoints.length }})</template></span>
          <span class="tab-short">{{ messages.bottom[t.shortKey] }}<template v-if="t.id === 'table'"> ({{ activeWaypoints.length }})</template></span>
        </button>
        <button
          type="button" class="btn btn-ghost btn-icon btn-sm"
          :title="messages.bottom.collapse" :aria-label="messages.bottom.collapse"
          data-testid="btn-toggle-bottom" @click="bottomDrawerOpen = !bottomDrawerOpen"
        >
          <AppIcon :name="bottomDrawerOpen ? 'chevronDown' : 'chevronUp'" :size="14" />
        </button>
      </div>
    </div>

    <div v-if="bottomDrawerOpen" ref="drawerBodyRef" class="drawer-body" :class="{ 'is-table': bottomTab === 'table' }" @scroll.passive="onDrawerScroll">
      <div v-if="bottomTab === 'safety'" class="safety-panel" data-testid="safety-issues-panel">
        <div v-if="!safety || localizedIssues.length === 0" class="safety-empty">
          <AppIcon name="check" :size="16" /><span>{{ messages.bottom.noIssues }}</span>
        </div>
        <div v-else class="issue-list">
          <div
            v-for="item in localizedIssues" :key="item.raw.id"
            class="issue-row" :class="`sev-${item.raw.severity}`" data-testid="safety-issue-item"
          >
            <div class="issue-main">
              <span class="badge" :class="item.raw.severity === 'error' ? 'badge-error' : 'badge-warn'">{{ item.text.domainLabel }}</span>
              <strong>{{ item.text.title }}</strong>
              <span class="issue-msg">{{ item.text.message }}</span>
            </div>
            <button v-if="typeof item.raw.waypointIndex === 'number' || item.raw.position" type="button" class="btn btn-sm" @click="flyToIssue(item.raw)">
              <AppIcon name="target" :size="12" />{{ messages.bottom.flyToIssue }}
              <span v-if="typeof item.raw.waypointIndex === 'number'" class="mono">#{{ item.raw.waypointIndex + 1 }}</span>
            </button>
          </div>
        </div>
      </div>

      <div v-else-if="bottomTab === 'profile'" class="profile-panel" data-testid="elevation-profile-chart">
        <div class="profile-legend">
          <span class="legend-item"><i class="dot-flight" /> {{ messages.bottom.flightProfileLegend }}</span>
          <span class="legend-item"><i class="dot-ground" /> {{ messages.bottom.groundProfileLegend }}</span>
          <span v-if="compiled && chartBaseGeometry" class="legend-stat mono">
            {{ messages.bottom.aglMin }}: {{ compiled.stats.minAglM.toFixed(1) }}m ·
            {{ messages.bottom.maxAlt }}: {{ chartBaseGeometry.peakMsl.toFixed(1) }}m
          </span>
        </div>
        <svg
          v-if="chartBaseGeometry" :viewBox="`0 0 ${chartBaseGeometry.W} ${chartBaseGeometry.H}`"
          class="profile-svg" preserveAspectRatio="none" @click="onProfileSvgClick"
        >
          <g v-for="tick in chartBaseGeometry.yTicks" :key="tick.val">
            <line :x1="chartBaseGeometry.padL" :x2="chartBaseGeometry.padL + chartBaseGeometry.plotW" :y1="tick.y" :y2="tick.y" class="grid-line" />
            <text :x="chartBaseGeometry.padL - 6" :y="tick.y + 3" class="axis-text" text-anchor="end">{{ tick.val }}m</text>
          </g>
          <polygon :points="chartBaseGeometry.groundArea" class="ground-fill" />
          <polyline :points="chartBaseGeometry.groundLine" class="ground-stroke" />
          <polyline :points="chartBaseGeometry.flightLine" class="flight-stroke" />
          <circle
            v-for="m in renderedMarkers" :key="m.index" :cx="m.x" :cy="m.y"
            :r="selectedWaypointIndex === m.index ? 5 : 3.2"
            :class="selectedWaypointIndex === m.index ? 'wp-dot-selected' : 'wp-dot'"
            @click.stop="flyToCompiledWp(m.index)"
          >
            <title>{{ profileTooltip(m) }}</title>
          </circle>
          <text :x="chartBaseGeometry.padL + chartBaseGeometry.plotW" :y="chartBaseGeometry.H - 4" class="axis-text" text-anchor="end">
            {{ chartBaseGeometry.maxDist.toFixed(0) }} m
          </text>
        </svg>
      </div>

      <div v-else-if="bottomTab === 'table'" class="table-panel">
        <table class="wp-table">
          <colgroup><col v-for="c in TABLE_COLS" :key="c.cls" :class="c.cls" /></colgroup>
          <thead><tr><th v-for="c in TABLE_COLS" :key="c.key">{{ messages.bottom[c.key] }}</th></tr></thead>
          <tbody>
            <tr v-if="virtualTableWindow.topSpacerPx > 0" class="spacer-row" aria-hidden="true">
              <td colspan="7" :style="{ height: `${virtualTableWindow.topSpacerPx}px` }" />
            </tr>
            <tr
              v-for="row in virtualTableWindow.rows" :key="row.wp.id + '-' + row.idx"
              :class="{ selected: selectedWaypointIndex === row.idx }" @click="flyToCompiledWp(row.idx)"
            >
              <td class="mono">#{{ row.idx + 1 }}</td>
              <td class="mono">{{ row.wp.lng.toFixed(6) }}, {{ row.wp.lat.toFixed(6) }}</td>
              <td class="mono">{{ row.wp.alt.toFixed(1) }}</td>
              <td class="mono">{{ (row.wp.speedMs ?? 0).toFixed(1) }} m/s</td>
              <td class="mono">{{ Math.round(row.wp.headingDeg ?? 0) }}°</td>
              <td class="mono">{{ Math.round(row.wp.gimbalPitchDeg ?? 0) }}°</td>
              <td class="mono">{{ row.wp.actions.length }}</td>
            </tr>
            <tr v-if="virtualTableWindow.bottomSpacerPx > 0" class="spacer-row" aria-hidden="true">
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
  flex-shrink: 0; display: flex; flex-direction: column;
  background: var(--bg-surface); border-top: 1px solid var(--border-subtle);
  z-index: 20; container-type: inline-size;
}
.tab-short { display: none; }
.drawer-bar {
  height: 36px; display: flex; align-items: center; justify-content: space-between;
  gap: 6px; padding: 0 8px; background: var(--bg-elevated); overflow: hidden;
}
.bar-left, .bar-tabs { display: flex; align-items: center; gap: 5px; min-width: 0; }
.bar-left { flex-shrink: 1; overflow: hidden; }
.bar-tabs { flex-shrink: 0; }
.safety-pill {
  display: inline-flex; align-items: center; gap: 5px; height: 24px; padding: 0 8px;
  border-radius: 999px; border: none; font-size: 11px; font-weight: 700;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%;
}
.domain-dots { display: flex; align-items: center; gap: 3px; flex-shrink: 0; }
.domain-chip { font-size: 10px; font-weight: 700; padding: 2px 5px; border-radius: 4px; }
.domain-chip.st-pass { background: var(--success-soft); color: var(--success); }
.domain-chip.st-warning { background: var(--warning-soft); color: var(--warning); }
.domain-chip.st-error { background: var(--danger-soft); color: var(--danger); }
.bar-tab {
  height: 26px; padding: 0 8px; border-radius: 6px; border: 1px solid transparent;
  background: transparent; color: var(--text-secondary); font-size: 11.5px; font-weight: 600; white-space: nowrap;
}
.bar-tab:hover { color: var(--text-primary); background: var(--bg-hover); }
.bar-tab.active { color: var(--accent); background: var(--accent-soft); border-color: var(--border-accent); }
.drawer-body { height: 176px; overflow-y: auto; padding: 8px 12px; border-top: 1px solid var(--border-subtle); }
.drawer-body.is-table { padding: 0 12px; }
.table-panel { box-sizing: border-box; }
.safety-empty {
  display: flex; align-items: center; gap: 8px; padding: 14px;
  border-radius: var(--radius-md); background: var(--success-soft); color: var(--success); font-weight: 500;
}
.issue-list { display: flex; flex-direction: column; gap: 6px; }
.issue-row {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 7px 10px; border-radius: var(--radius-sm);
  border: 1px solid var(--row-border, var(--border-subtle)); background: var(--bg-elevated);
}
.issue-main { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; font-size: 12px; }
.issue-msg { color: var(--text-secondary); }
.profile-panel { display: flex; flex-direction: column; height: 100%; gap: 4px; }
.profile-legend { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; font-size: 11px; color: var(--text-secondary); }
.legend-item { display: inline-flex; align-items: center; gap: 5px; }
.dot-flight, .dot-ground { width: 10px; height: 3px; border-radius: 2px; display: inline-block; }
.dot-flight { background: var(--accent); }
.dot-ground { background: var(--success); }
.legend-stat { margin-left: auto; color: var(--text-primary); }
.profile-svg { width: 100%; flex: 1; min-height: 115px; cursor: crosshair; }
.grid-line { stroke: var(--border-subtle); stroke-dasharray: 3 3; }
.axis-text { fill: var(--text-muted); font-size: 10px; font-family: var(--font-mono); }
.ground-fill { fill: var(--success-soft); }
.ground-stroke { fill: none; stroke: var(--success); stroke-width: 1.6; }
.flight-stroke { fill: none; stroke: var(--accent); stroke-width: 2.3; }
.wp-dot { fill: var(--accent); stroke: var(--bg-surface); stroke-width: 1.2; cursor: pointer; }
.wp-dot-selected { fill: var(--warning); stroke: #ffffff; stroke-width: 1.5; cursor: pointer; }
.wp-table { width: 100%; min-width: 560px; table-layout: fixed; border-collapse: separate; border-spacing: 0; font-size: 11.5px; }
.wp-table col.col-idx, .wp-table col.col-yaw, .wp-table col.col-gimbal { width: 10%; }
.wp-table col.col-coord { width: 34%; }
.wp-table col.col-alt { width: 12%; }
.wp-table col.col-speed { width: 13%; }
.wp-table col.col-actions { width: 11%; }
.wp-table th, .wp-table td {
  height: 28px; padding: 0 8px; border-bottom: 1px solid var(--border-subtle);
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; box-sizing: border-box;
}
.wp-table th { text-align: left; color: var(--text-secondary); position: sticky; top: 0; z-index: 2; background: var(--bg-surface); }
.wp-table tbody tr { height: 28px; cursor: pointer; }
.wp-table tbody tr:hover { background: var(--bg-hover); }
.wp-table tbody tr.selected { background: var(--accent-soft); }
.wp-table tbody tr.spacer-row { height: auto; cursor: default; pointer-events: none; }
.wp-table tbody tr.spacer-row:hover { background: transparent; }
.wp-table tbody tr.spacer-row td { padding: 0; border-bottom: none; height: auto; }

@container (max-width: 820px) { .domain-dots { display: none; } }
@container (max-width: 640px) {
  .tab-full { display: none; } .tab-short { display: inline; }
  .bar-tab { padding: 0 6px; font-size: 11px; } .bar-tabs { gap: 3px; }
}
@container (max-width: 430px) {
  .drawer-bar { padding: 0 5px; gap: 4px; }
  .safety-pill { padding: 0 6px; font-size: 10px; max-width: 132px; }
  .bar-tab { padding: 0 5px; font-size: 10.5px; }
}
</style>
