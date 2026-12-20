<script setup lang="ts">
import { ref } from 'vue';
import type { MissionType } from '@open-wayline/core';
import { locale, messages, toggleLocale } from '../i18n';
import {
  activeWaypoints,
  canExportKmz,
  importKmzFile,
  interactionTool,
  isCompiling,
  kmzModalOpen,
  leftDrawerOpen,
  mission,
  rightDrawerOpen,
  setTool,
  switchMissionMode,
  theme,
  toggleTheme,
  triggerUiKmzExport,
} from '../store/studioStore';
import AppIcon, { type IconName } from './AppIcon.vue';

const kmzInputRef = ref<HTMLInputElement | null>(null);

const MODE_ITEMS: Array<{
  type: MissionType;
  icon: IconName;
  shortEn: string;
  shortZh: string;
}> = [
  { type: 'waypoint', icon: 'route', shortEn: 'Waypoint', shortZh: '航点' },
  { type: 'mapping2d', icon: 'grid', shortEn: 'Area 2D', shortZh: '建图2D' },
  { type: 'mapping3d', icon: 'cube', shortEn: '3D Oblique', shortZh: '倾斜3D' },
  { type: 'mappingStrip', icon: 'corridor', shortEn: 'Strip', shortZh: '带状' },
  { type: 'facade', icon: 'facade', shortEn: 'Facade', shortZh: '立面' },
  { type: 'mappingPrism', icon: 'orbit', shortEn: 'Prism', shortZh: '棱柱' },
  { type: 'mappingCylinder', icon: 'target', shortEn: 'Cylinder', shortZh: '圆柱' },
  { type: 'surfaceInspect', icon: 'inspect', shortEn: 'Surface', shortZh: '贴近巡检' },
  { type: 'targetDetection', icon: 'radar', shortEn: 'AI Patrol', shortZh: 'AI巡检' },
];

function toggleLeft(): void {
  const next = !leftDrawerOpen.value;
  leftDrawerOpen.value = next;
  if (next && window.innerWidth <= 900) {
    rightDrawerOpen.value = false;
  }
}

function toggleRight(): void {
  const next = !rightDrawerOpen.value;
  rightDrawerOpen.value = next;
  if (next && window.innerWidth <= 900) {
    leftDrawerOpen.value = false;
  }
}

function onModeSelectChange(ev: Event): void {
  const val = (ev.target as HTMLSelectElement).value as MissionType;
  switchMissionMode(val);
}

function triggerKmzImport(): void {
  if (interactionTool.value !== 'select') {
    setTool('select');
  }
  kmzInputRef.value?.click();
}

function openKmzModal(): void {
  if (interactionTool.value !== 'select') {
    setTool('select');
  }
  kmzModalOpen.value = true;
}

async function onKmzFilePicked(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    await importKmzFile(file);
  } finally {
    input.value = '';
  }
}
</script>

<template>
  <header class="top-header" data-testid="top-header">
    <!-- Left: Panel Toggle + Brand -->
    <div class="header-left">
      <button
        type="button"
        class="btn btn-icon"
        :class="{ 'btn-active': leftDrawerOpen }"
        :title="messages.header.toggleLeft"
        :aria-label="messages.header.toggleLeft"
        data-testid="btn-toggle-left"
        @click="toggleLeft"
      >
        <AppIcon name="panelLeft" :size="15" />
      </button>

      <div class="brand-lockup">
        <span class="brand-mark" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 32 32">
            <rect width="32" height="32" rx="7" fill="#0b1220" stroke="#38bdf8" stroke-width="1.5" />
            <path
              d="M6 22L13 11L19 17L26 8"
              stroke="#38bdf8"
              stroke-width="2.6"
              fill="none"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
            <circle cx="6" cy="22" r="2.4" fill="#10b981" />
            <circle cx="13" cy="11" r="2.4" fill="#38bdf8" />
            <circle cx="19" cy="17" r="2.4" fill="#38bdf8" />
            <circle cx="26" cy="8" r="2.4" fill="#f59e0b" />
          </svg>
        </span>
        <span class="brand-name">{{ messages.app.brand }}</span>
        <span v-if="isCompiling" class="compile-dot" :title="messages.app.compiling" />
      </div>
    </div>

    <!-- Center: Mode Switcher (Desktop pill strip / Narrow select) -->
    <nav class="mode-strip" :aria-label="messages.header.modeNavAria" data-testid="mode-switcher">
      <button
        v-for="item in MODE_ITEMS"
        :key="item.type"
        type="button"
        class="mode-pill"
        :class="{ active: mission.type === item.type }"
        :title="messages.modes[item.type]"
        :data-testid="`mode-btn-${item.type}`"
        @click="switchMissionMode(item.type)"
      >
        <AppIcon :name="item.icon" :size="12" />
        <span>{{ locale === 'zh' ? item.shortZh : item.shortEn }}</span>
      </button>
    </nav>

    <div class="mode-select-wrap">
      <select
        class="select mode-select"
        :value="mission.type"
        :aria-label="messages.header.modeSelectAria"
        data-testid="mode-select-mobile"
        @change="onModeSelectChange"
      >
        <option v-for="item in MODE_ITEMS" :key="item.type" :value="item.type">
          {{ messages.modes[item.type] }}
        </option>
      </select>
    </div>

    <!-- Right: KMZ / Language / Theme / Inspector Toggle -->
    <div class="header-right">
      <input
        ref="kmzInputRef"
        type="file"
        accept=".kmz"
        class="sr-only"
        data-testid="input-import-kmz"
        @change="onKmzFilePicked"
      />

      <button
        type="button"
        class="btn"
        :title="messages.header.importKmz"
        :aria-label="messages.header.importKmz"
        data-testid="btn-import-kmz"
        @click="triggerKmzImport"
      >
        <AppIcon name="upload" :size="14" />
        <span class="label-desktop">{{ messages.header.importKmz }}</span>
      </button>

      <button
        type="button"
        class="btn"
        :title="messages.header.inspectKmz"
        :aria-label="messages.header.inspectKmz"
        data-testid="btn-open-kmz-modal"
        @click="openKmzModal"
      >
        <AppIcon name="code" :size="14" />
        <span class="label-desktop">{{ messages.header.inspectKmz }}</span>
      </button>

      <button
        type="button"
        class="btn btn-primary"
        :disabled="!canExportKmz"
        :title="
          activeWaypoints.length === 0
            ? messages.toast.kmzEmptyError
            : !canExportKmz
              ? messages.toast.kmzInsufficientWaypointsError
              : messages.header.exportKmz
        "
        :aria-label="messages.header.exportKmz"
        data-testid="btn-export-kmz"
        @click="triggerUiKmzExport"
      >
        <AppIcon name="download" :size="14" />
        <span class="label-desktop">{{ messages.header.exportKmz }}</span>
      </button>

      <button
        type="button"
        class="btn btn-lang"
        :title="locale === 'en' ? '切换到中文' : 'Switch to English'"
        :aria-label="locale === 'en' ? '切换到中文' : 'Switch to English'"
        data-testid="btn-toggle-locale"
        @click="toggleLocale"
      >
        {{ locale === 'en' ? '中' : 'EN' }}
      </button>

      <button
        type="button"
        class="btn btn-icon"
        :title="theme === 'dark' ? messages.header.themeLight : messages.header.themeDark"
        :aria-label="theme === 'dark' ? messages.header.themeLight : messages.header.themeDark"
        data-testid="btn-toggle-theme"
        @click="toggleTheme"
      >
        <AppIcon :name="theme === 'dark' ? 'sun' : 'moon'" :size="15" />
      </button>

      <button
        type="button"
        class="btn btn-icon"
        :class="{ 'btn-active': rightDrawerOpen }"
        :title="messages.header.toggleRight"
        :aria-label="messages.header.toggleRight"
        data-testid="btn-toggle-right"
        @click="toggleRight"
      >
        <AppIcon name="panelRight" :size="15" />
      </button>
    </div>
  </header>
</template>

<style scoped>
.top-header {
  height: var(--header-h);
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 0 10px;
  background: var(--bg-surface);
  border-bottom: 1px solid var(--border-subtle);
  z-index: 40;
  max-width: 100vw;
  overflow: hidden;
}

.header-left,
.header-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.brand-lockup {
  display: flex;
  align-items: center;
  gap: 7px;
  padding-right: 4px;
}

.brand-mark {
  display: inline-flex;
  align-items: center;
}

.brand-name {
  font-weight: 700;
  font-size: 13.5px;
  letter-spacing: -0.01em;
  color: var(--text-primary);
}

.compile-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--warning);
  animation: pulse 0.9s infinite alternate;
}

@keyframes pulse {
  from {
    opacity: 0.4;
  }
  to {
    opacity: 1;
  }
}

.mode-strip {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  flex-shrink: 1;
  overflow-x: auto;
  scrollbar-width: none;
  padding: 2px;
  border-radius: var(--radius-md);
  background: var(--bg-input);
  border: 1px solid var(--border-subtle);
}

.mode-strip::-webkit-scrollbar {
  display: none;
}

.mode-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 26px;
  padding: 0 7px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 500;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background 0.14s ease, color 0.14s ease;
}

.mode-pill:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.mode-pill.active {
  background: var(--accent-strong);
  color: #ffffff;
}

.mode-select-wrap {
  display: none;
  flex: 1;
  min-width: 0;
  max-width: 170px;
}

.mode-select {
  height: 30px;
  font-size: 12px;
  font-weight: 600;
}

.btn-lang {
  min-width: 30px;
  padding: 0 7px;
  font-weight: 600;
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}

@media (max-width: 1320px) {
  .label-desktop {
    display: none;
  }
}

@media (max-width: 1160px) {
  .mode-strip {
    display: none;
  }
  .mode-select-wrap {
    display: block;
  }
}

@media (max-width: 600px) {
  .top-header {
    padding: 0 6px;
    gap: 4px;
  }
  .brand-name {
    display: none;
  }
  .header-left,
  .header-right {
    gap: 3px;
  }
  .header-right .btn:not(.btn-icon) {
    padding: 0 7px;
  }
  .mode-select-wrap {
    max-width: 118px;
  }
}
</style>
