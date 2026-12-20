<script setup lang="ts">
import { ref } from 'vue';
import type { BuiltInBasemapId } from '@open-wayline/sdk/protocol';
import { locale, messages } from '../i18n';
import { BASEMAP_OPTIONS } from '../cesium/offlineImagery';
import { CAMPUS_SAMPLE_PRESETS } from '../data/sampleMissions';
import {
  addDemoNfzNearCampus,
  basemapConfig,
  clearElevationGrid,
  clearInactiveSavedMissions,
  createNewMission,
  dismissServerMissions,
  elevationGrid,
  focusLoadedAsset,
  getSceneController,
  importNfzGeoJsonFile,
  importSurveyBoundaryFile,
  interactionTool,
  jumpToCoordinates,
  leftDrawerOpen,
  leftTab,
  load3DTilesUrl,
  loadCampusSample,
  loadGeoTiffFile,
  loadLocalGltf,
  loadMissionIntoEditor,
  loadSampleCampusDem,
  loadedAssets,
  locateBrowserGps,
  mission,
  nfzs,
  pullMissionsFromLocalServer,
  pushMissionToLocalServer,
  pushToast,
  removeLoadedAsset,
  removeNfz,
  removeSavedMission,
  saveAllServerMissionsLocally,
  savedMissions,
  selectServerMission,
  serverConnected,
  serverMissions,
  serverUrl,
  setBasemap,
  showDemoCampus,
  toggleDemoCampus,
  toggleDrawingTool,
  toggleLoadedAssetVisibility,
  type LeftTab,
} from '../store/studioStore';
import { searchPlaceLocations, type PlaceSearchResult } from '../utils/geoImportAndSearch';
import AppIcon, { type IconName } from './AppIcon.vue';

const tilesUrlInput = ref('');
const tilesNameInput = ref('');
const tilesLoading = ref(false);
const customMapUrl = ref('');
const customMapScheme = ref<'xyz' | 'tms'>('xyz');
const locationQuery = ref('');
const locationSearching = ref(false);
const locationResults = ref<PlaceSearchResult[]>([]);

const gltfInputRef = ref<HTMLInputElement | null>(null);
const demInputRef = ref<HTMLInputElement | null>(null);
const nfzInputRef = ref<HTMLInputElement | null>(null);
const surveyInputRef = ref<HTMLInputElement | null>(null);
const locationInputRef = ref<HTMLInputElement | null>(null);

const TABS: Array<{ id: LeftTab; icon: IconName }> = [
  { id: 'missions', icon: 'route' },
  { id: 'models', icon: 'building' },
  { id: 'nfz', icon: 'shield' },
  { id: 'map', icon: 'map' },
];

async function handleLoad3DTiles(): Promise<void> {
  const url = tilesUrlInput.value.trim();
  if (!url) return;
  tilesLoading.value = true;
  try {
    const ok = await load3DTilesUrl(url, tilesNameInput.value.trim() || undefined, false);
    if (ok) {
      tilesUrlInput.value = '';
      tilesNameInput.value = '';
    }
  } finally {
    tilesLoading.value = false;
  }
}

function handleGltfChange(ev: Event): void {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) {
    loadLocalGltf(file);
  }
  input.value = '';
}

async function handleDemChange(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) {
    await loadGeoTiffFile(file);
  }
  input.value = '';
}

async function handleNfzGeoJsonChange(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) {
    await importNfzGeoJsonFile(file);
  }
  input.value = '';
}

async function handleSurveyFileChange(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) {
    await importSurveyBoundaryFile(file);
  }
  input.value = '';
}

function selectLocationResult(hit: PlaceSearchResult): void {
  const label = locale.value === 'zh' ? hit.nameZh : hit.nameEn;
  jumpToCoordinates({ lng: hit.lng, lat: hit.lat }, label);
  locationResults.value = [];
}

async function handleLocationJump(): Promise<void> {
  const domVal = locationInputRef.value?.value;
  if (typeof domVal === 'string' && domVal !== locationQuery.value) {
    locationQuery.value = domVal;
  }
  const q = locationQuery.value.trim();
  if (!q) return;
  locationSearching.value = true;
  try {
    const hits = await searchPlaceLocations(q);
    if (hits.length === 0) {
      locationResults.value = [];
      pushToast('warning', messages.value.toast.locationNotFound);
      return;
    }
    const first = hits[0]!;
    jumpToCoordinates(
      { lng: first.lng, lat: first.lat },
      locale.value === 'zh' ? first.nameZh : first.nameEn,
    );
    locationResults.value = hits.length > 1 ? hits.slice(0, 5) : [];
  } finally {
    locationSearching.value = false;
  }
}

function onInputEnterSubmit(ev: KeyboardEvent, action: () => void | Promise<void>): void {
  if (ev.isComposing || ev.keyCode === 229) return;
  ev.preventDefault();
  void action();
}

function selectBasemapProvider(provider: BuiltInBasemapId): void {
  if (provider === 'custom') {
    setBasemap({
      provider: 'custom',
      url: customMapUrl.value.trim() || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
      scheme: customMapScheme.value,
    });
    return;
  }
  setBasemap({ provider });
}

function applyCustomBasemap(): void {
  if (!customMapUrl.value.trim()) return;
  setBasemap({
    provider: 'custom',
    url: customMapUrl.value.trim(),
    scheme: customMapScheme.value,
  });
}

function flyToCampus(): void {
  getSceneController()?.flyToCampus(0.8);
}
</script>

<template>
  <aside
    class="left-sidebar"
    :class="{ open: leftDrawerOpen }"
    data-testid="left-sidebar"
    :aria-label="messages.left.regionAria"
  >
    <div class="sidebar-tabs">
      <button
        v-for="tab in TABS"
        :key="tab.id"
        type="button"
        class="tab-btn"
        :class="{ active: leftTab === tab.id }"
        :data-testid="`left-tab-${tab.id}`"
        @click="leftTab = tab.id"
      >
        <AppIcon :name="tab.icon" :size="14" />
        <span>
          {{
            tab.id === 'missions'
              ? messages.left.tabMissions
              : tab.id === 'models'
                ? messages.left.tabModels
                : tab.id === 'nfz'
                  ? messages.left.tabNfz
                  : messages.left.tabMap
          }}
        </span>
      </button>
    </div>

    <div class="sidebar-scroll">
      <input
        ref="surveyInputRef"
        type="file"
        accept=".kml,.geojson,.json"
        class="sr-only"
        data-testid="input-survey-file"
        @change="handleSurveyFileChange"
      />

      <!-- SHARED LOCATION JUMP & SURVEY IMPORT CARD (Missions & Map Tabs) -->
      <div v-if="leftTab === 'missions' || leftTab === 'map'" class="section-card">
        <div class="section-title">
          <span>{{ messages.left.locationTitle }}</span>
        </div>
        <div class="search-inline-row">
          <input
            ref="locationInputRef"
            :value="locationQuery"
            class="input"
            type="text"
            :placeholder="messages.left.locationPlaceholder"
            data-testid="input-location-search"
            @input="locationQuery = ($event.target as HTMLInputElement).value"
            @keydown.enter="onInputEnterSubmit($event, handleLocationJump)"
          />
          <button
            type="button"
            class="btn btn-sm btn-primary search-go-btn"
            :disabled="locationSearching"
            data-testid="btn-location-go"
            @click="handleLocationJump"
          >
            {{ messages.left.locationGo }}
          </button>
        </div>

        <div v-if="locationResults.length > 0" class="location-hit-list" data-testid="location-results">
          <button
            v-for="(hit, idx) in locationResults"
            :key="`${hit.lng}_${hit.lat}_${idx}`"
            type="button"
            class="location-hit-btn"
            @click="selectLocationResult(hit)"
          >
            <span class="location-hit-name">{{ locale === 'zh' ? hit.nameZh : hit.nameEn }}</span>
            <span class="location-hit-coord mono">{{ hit.lat.toFixed(3) }}°, {{ hit.lng.toFixed(3) }}°</span>
          </button>
        </div>

        <div class="btn-row" style="margin-top: 6px">
          <button
            type="button"
            class="btn btn-sm"
            data-testid="btn-location-gps"
            @click="locateBrowserGps"
          >
            <AppIcon name="target" :size="12" />
            <span>{{ messages.left.locationGps }}</span>
          </button>
          <button
            type="button"
            class="btn btn-sm"
            data-testid="btn-new-mission-here"
            @click="createNewMission(mission.type)"
          >
            <AppIcon name="plus" :size="12" />
            <span>{{ messages.left.locationNewHere }}</span>
          </button>
        </div>

        <button
          type="button"
          class="btn btn-sm full-btn"
          style="margin-top: 6px"
          :title="messages.left.importSurveyHint"
          data-testid="btn-import-survey"
          @click="surveyInputRef?.click()"
        >
          <AppIcon name="upload" :size="13" />
          <span>{{ messages.left.importSurveyBtn }}</span>
        </button>
      </div>

      <!-- TAB 1: MISSIONS & PRESETS -->
      <template v-if="leftTab === 'missions'">
        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.left.samplePresets }}</span>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              data-testid="btn-new-mission"
              @click="createNewMission('waypoint')"
            >
              <AppIcon name="plus" :size="12" />
              {{ messages.left.newMission }}
            </button>
          </div>
          <div class="preset-grid">
            <button
              v-for="preset in CAMPUS_SAMPLE_PRESETS"
              :key="preset.type"
              type="button"
              class="preset-chip"
              :class="{ active: mission.type === preset.type }"
              :data-testid="`preset-${preset.type}`"
              @click="loadCampusSample(preset.type)"
            >
              <span class="preset-tag mono">{{ locale === 'zh' ? preset.tagZh : preset.tag }}</span>
              <span class="preset-name">{{ locale === 'zh' ? preset.labelZh : preset.labelEn }}</span>
            </button>
          </div>
        </div>

        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.left.savedMissions }}</span>
            <div class="title-right-group">
              <button
                v-if="savedMissions.length > 1"
                type="button"
                class="btn btn-ghost btn-sm clear-saved-btn"
                :title="messages.left.clearSavedMissionsTitle"
                :aria-label="messages.left.clearSavedMissionsTitle"
                data-testid="btn-clear-saved-missions"
                @click="clearInactiveSavedMissions"
              >
                {{ messages.left.clearSavedMissions }}
              </button>
              <span class="badge badge-info mono">{{ savedMissions.length }}</span>
            </div>
          </div>
          <div class="mission-list" data-testid="saved-missions-list">
            <div
              v-for="item in savedMissions"
              :key="item.id"
              class="mission-row"
              :class="{ active: item.id === mission.id }"
              @click="loadMissionIntoEditor(item, true)"
            >
              <div class="mission-row-meta">
                <div class="mission-row-name">{{ item.name }}</div>
                <div class="mission-row-sub">
                  {{ messages.modes[item.type] }} · {{ item.droneId.toUpperCase() }}
                </div>
              </div>
              <button
                type="button"
                class="btn btn-ghost btn-icon btn-sm"
                :title="messages.left.deleteMission"
                :aria-label="messages.left.deleteMission"
                @click.stop="removeSavedMission(item.id)"
              >
                <AppIcon name="trash" :size="13" />
              </button>
            </div>
          </div>
        </div>

        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.left.serverSyncTitle }}</span>
            <span
              class="badge"
              :class="serverConnected ? 'badge-pass' : 'badge-info'"
              data-testid="server-sync-badge"
            >
              {{ serverConnected ? messages.left.serverConnected : messages.left.serverOffline }}
            </span>
          </div>
          <div class="field-group">
            <label class="field-label">{{ messages.left.serverUrl }}</label>
            <input
              :value="serverUrl"
              class="input mono"
              type="url"
              @input="serverUrl = ($event.target as HTMLInputElement).value"
            />
          </div>
          <div class="btn-row">
            <button
              type="button"
              class="btn btn-sm"
              data-testid="btn-server-push"
              @click="pushMissionToLocalServer"
            >
              <AppIcon name="server" :size="12" />
              <span>{{ messages.left.syncPush }}</span>
            </button>
            <button
              type="button"
              class="btn btn-sm"
              data-testid="btn-server-pull"
              @click="pullMissionsFromLocalServer"
            >
              <AppIcon name="download" :size="12" />
              <span>{{ messages.left.syncPull }}</span>
            </button>
          </div>

          <div
            v-if="serverMissions.length > 0"
            class="server-picker-box"
            data-testid="server-mission-picker"
          >
            <div class="server-picker-head">
              <span class="server-picker-title">
                {{ messages.left.serverCatalogTitle }} ({{ serverMissions.length }})
              </span>
              <div class="title-right-group">
                <button
                  v-if="serverMissions.length > 1"
                  type="button"
                  class="btn btn-ghost btn-sm clear-saved-btn"
                  data-testid="btn-server-import-all"
                  @click="saveAllServerMissionsLocally"
                >
                  {{ messages.left.serverImportAll }}
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon btn-sm"
                  :title="messages.left.serverCloseCatalog"
                  :aria-label="messages.left.serverCloseCatalog"
                  data-testid="btn-server-close-picker"
                  @click="dismissServerMissions"
                >
                  <AppIcon name="x" :size="12" />
                </button>
              </div>
            </div>
            <div class="mission-list">
              <button
                v-for="srvItem in serverMissions"
                :key="srvItem.id"
                type="button"
                class="mission-row server-mission-option"
                :class="{ active: srvItem.id === mission.id }"
                :data-testid="`server-mission-item-${srvItem.id}`"
                @click="selectServerMission(srvItem)"
              >
                <div class="mission-row-meta">
                  <div class="mission-row-name">{{ srvItem.name }}</div>
                  <div class="mission-row-sub">
                    {{ messages.modes[srvItem.type] }} · {{ srvItem.droneId.toUpperCase() }}
                  </div>
                </div>
                <AppIcon name="download" :size="13" />
              </button>
            </div>
          </div>
        </div>
      </template>

      <!-- TAB 2: 3D MODELS & GEOTIFF DEM -->
      <template v-else-if="leftTab === 'models'">
        <div class="section-card">
          <div class="toggle-row">
            <div>
              <div class="card-heading">{{ messages.left.demoCampus }}</div>
              <div class="card-desc">{{ messages.left.demoCampusDesc }}</div>
            </div>
            <button
              type="button"
              class="switch"
              role="switch"
              :aria-checked="showDemoCampus"
              data-testid="toggle-demo-campus"
              @click="toggleDemoCampus()"
            />
          </div>
          <button
            type="button"
            class="btn btn-sm full-btn"
            style="margin-top: 8px"
            data-testid="btn-fly-campus"
            @click="flyToCampus"
          >
            <AppIcon name="building" :size="13" />
            {{ messages.left.flyToCampus }}
          </button>
        </div>

        <div class="section-card">
          <div class="section-title">{{ messages.left.tiles3dTitle }}</div>
          <div class="field-group">
            <input
              :value="tilesUrlInput"
              class="input mono"
              type="url"
              :placeholder="messages.left.tiles3dPlaceholder"
              data-testid="input-3dtiles-url"
              @input="tilesUrlInput = ($event.target as HTMLInputElement).value"
              @keydown.enter="onInputEnterSubmit($event, handleLoad3DTiles)"
            />
          </div>
          <div class="field-group">
            <input
              :value="tilesNameInput"
              class="input"
              type="text"
              :placeholder="messages.left.tiles3dLabelPlaceholder"
              @input="tilesNameInput = ($event.target as HTMLInputElement).value"
              @keydown.enter="onInputEnterSubmit($event, handleLoad3DTiles)"
            />
          </div>
          <button
            type="button"
            class="btn btn-primary btn-sm full-btn"
            :disabled="tilesLoading || !tilesUrlInput.trim()"
            data-testid="btn-load-3dtiles"
            @click="handleLoad3DTiles"
          >
            <AppIcon name="cube" :size="13" />
            {{ messages.left.load3dTiles }}
          </button>
        </div>

        <div class="section-card">
          <div class="section-title">{{ messages.left.gltfTitle }}</div>
          <input
            ref="gltfInputRef"
            type="file"
            accept=".glb,.gltf"
            class="sr-only"
            @change="handleGltfChange"
          />
          <button type="button" class="btn btn-sm full-btn" @click="gltfInputRef?.click()">
            <AppIcon name="upload" :size="13" />
            {{ messages.left.uploadGltf }}
          </button>
        </div>

        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.left.demTitle }}</span>
            <span v-if="elevationGrid" class="badge badge-pass">{{ messages.left.demLoaded }}</span>
          </div>
          <input
            ref="demInputRef"
            type="file"
            accept=".tif,.tiff"
            class="sr-only"
            data-testid="input-geotiff"
            @change="handleDemChange"
          />
          <div class="btn-row" :class="{ single: !elevationGrid }">
            <button type="button" class="btn btn-sm" @click="demInputRef?.click()">
              <AppIcon name="mountain" :size="13" />
              <span>{{ messages.left.uploadDem }}</span>
            </button>
            <button
              v-if="elevationGrid"
              type="button"
              class="btn btn-sm btn-danger"
              @click="clearElevationGrid"
            >
              {{ messages.left.demClear }}
            </button>
          </div>
          <button
            type="button"
            class="btn btn-sm full-btn"
            style="margin-top: 6px"
            data-testid="btn-load-sample-dem"
            @click="loadSampleCampusDem"
          >
            <AppIcon name="sparkles" :size="12" />
            {{ messages.left.loadSampleDem }}
          </button>
          <div v-if="elevationGrid" class="dem-meta mono">
            {{ elevationGrid.sourceName || 'GeoTIFF DEM' }} · {{ elevationGrid.width }}×{{
              elevationGrid.height
            }}
          </div>
        </div>

        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.left.loadedAssets }}</span>
            <span class="badge badge-info mono">{{ loadedAssets.length }}</span>
          </div>
          <div v-if="loadedAssets.length === 0" class="empty-note">
            {{ messages.left.noAssets }}
          </div>
          <div v-else class="asset-list">
            <div
              v-for="asset in loadedAssets"
              :key="asset.id"
              class="asset-row"
              :class="{ muted: !asset.visible }"
              :title="messages.left.flyToAsset"
              :data-testid="`asset-row-${asset.id}`"
              @click="focusLoadedAsset(asset)"
            >
              <div class="mission-row-meta">
                <div class="asset-name">{{ asset.name }}</div>
                <div class="asset-sub mono">{{ asset.kind.toUpperCase() }}</div>
              </div>
              <div class="asset-actions" @click.stop>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon btn-sm"
                  :title="messages.left.flyToAsset"
                  :aria-label="messages.left.flyToAsset"
                  data-testid="btn-asset-fly"
                  @click="focusLoadedAsset(asset)"
                >
                  <AppIcon name="target" :size="13" />
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon btn-sm"
                  :title="asset.visible ? messages.left.hideAsset : messages.left.showAsset"
                  :aria-label="asset.visible ? messages.left.hideAsset : messages.left.showAsset"
                  data-testid="btn-asset-visibility"
                  @click="toggleLoadedAssetVisibility(asset.id)"
                >
                  <AppIcon :name="asset.visible ? 'eye' : 'eyeOff'" :size="13" />
                </button>
                <button
                  type="button"
                  class="btn btn-ghost btn-icon btn-sm"
                  :title="messages.left.removeAsset"
                  :aria-label="messages.left.removeAsset"
                  data-testid="btn-asset-remove"
                  @click="removeLoadedAsset(asset)"
                >
                  <AppIcon name="trash" :size="13" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </template>

      <!-- TAB 3: NO-FLY ZONES -->
      <template v-else-if="leftTab === 'nfz'">
        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.left.nfzTitle }}</span>
            <span class="badge" :class="nfzs.length ? 'badge-error' : 'badge-info'">
              {{ nfzs.length }}
            </span>
          </div>

          <input
            ref="nfzInputRef"
            type="file"
            accept=".geojson,.json"
            class="sr-only"
            data-testid="input-nfz-geojson"
            @change="handleNfzGeoJsonChange"
          />

          <div class="stack-btns">
            <button
              type="button"
              class="btn btn-sm full-btn"
              :class="interactionTool === 'drawNfz' ? 'btn-primary' : ''"
              data-testid="btn-draw-nfz"
              @click="toggleDrawingTool('drawNfz')"
            >
              <AppIcon name="shield" :size="13" />
              {{
                interactionTool === 'drawNfz' ? messages.left.stopDraw : messages.left.drawNfz
              }}
            </button>
            <button
              type="button"
              class="btn btn-sm btn-danger full-btn"
              data-testid="btn-add-demo-nfz"
              @click="addDemoNfzNearCampus"
            >
              <AppIcon name="alert" :size="13" />
              {{ messages.left.addDemoNfz }}
            </button>
            <button type="button" class="btn btn-sm full-btn" @click="nfzInputRef?.click()">
              <AppIcon name="upload" :size="13" />
              {{ messages.left.importNfzGeoJson }}
            </button>
          </div>
        </div>

        <div class="section-card">
          <div v-if="nfzs.length === 0" class="empty-note">{{ messages.left.noNfz }}</div>
          <div v-else class="asset-list">
            <div v-for="z in nfzs" :key="z.id" class="asset-row">
              <div>
                <div class="asset-name">{{ z.name }}</div>
                <div class="asset-sub mono">
                  {{ z.polygon.length }} {{ messages.left.nfzPtsSuffix }} · {{ z.minAltM ?? 0 }}–{{
                    z.maxAltM ?? 150
                  }}m
                </div>
              </div>
              <button
                type="button"
                class="btn btn-ghost btn-icon btn-sm"
                :title="messages.left.removeNfz"
                :aria-label="messages.left.removeNfz"
                data-testid="btn-remove-nfz"
                @click="removeNfz(z.id)"
              >
                <AppIcon name="trash" :size="13" />
              </button>
            </div>
          </div>
        </div>
      </template>

      <!-- TAB 4: BASEMAP SWITCHER -->
      <template v-else-if="leftTab === 'map'">
        <div class="section-card">
          <div class="section-title">{{ messages.left.basemapTitle }}</div>
          <div class="basemap-list">
            <button
              v-for="opt in BASEMAP_OPTIONS"
              :key="opt.id"
              type="button"
              class="basemap-item"
              :class="{ active: basemapConfig.provider === opt.id }"
              :data-testid="`basemap-${opt.id}`"
              @click="selectBasemapProvider(opt.id)"
            >
              <span class="basemap-label">{{ messages.left[opt.labelKey] }}</span>
              <span v-if="opt.offline" class="badge badge-pass">
                {{ messages.left.basemapOfflineBadge }}
              </span>
              <span v-else-if="opt.domesticDirect" class="badge badge-info">
                {{ messages.left.basemapDomesticBadge }}
              </span>
            </button>
          </div>

          <div v-if="basemapConfig.provider === 'custom'" class="custom-map-box">
            <div class="field-group">
              <input
                :value="customMapUrl"
                class="input mono"
                type="url"
                :placeholder="messages.left.customUrlPlaceholder"
                @input="customMapUrl = ($event.target as HTMLInputElement).value"
                @keydown.enter="onInputEnterSubmit($event, applyCustomBasemap)"
              />
            </div>
            <div class="custom-row">
              <select v-model="customMapScheme" class="select" style="width: 84px">
                <option value="xyz">XYZ</option>
                <option value="tms">TMS</option>
              </select>
              <button
                type="button"
                class="btn btn-primary btn-sm"
                style="flex: 1"
                @click="applyCustomBasemap"
              >
                {{ messages.left.applyCustom }}
              </button>
            </div>
          </div>
        </div>
      </template>
    </div>
  </aside>
</template>

<style scoped>
.left-sidebar {
  width: var(--left-w);
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-surface);
  border-right: 1px solid var(--border-subtle);
  overflow: hidden;
  transition: width 0.2s ease, transform 0.2s ease;
}

.left-sidebar:not(.open) {
  width: 0;
  border-right: none;
}

.sidebar-tabs {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 2px;
  padding: 6px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
}

.tab-btn {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  padding: 6px 2px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: 10.5px;
  font-weight: 600;
}

.tab-btn:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.tab-btn.active {
  color: var(--accent);
  background: var(--accent-soft);
  border-color: var(--border-accent);
}

.sidebar-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
}

.preset-grid {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.preset-chip {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  text-align: left;
  transition: border-color 0.14s ease, background 0.14s ease;
}

.preset-chip:hover {
  border-color: var(--border-strong);
  background: var(--bg-hover);
}

.preset-chip.active {
  border-color: var(--border-accent);
  background: var(--accent-soft);
}

.preset-tag {
  font-size: 10px;
  font-weight: 700;
  padding: 2px 5px;
  border-radius: 4px;
  background: var(--bg-elevated);
  color: var(--accent);
  flex-shrink: 0;
}

.preset-name {
  font-size: 12px;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mission-list,
.asset-list,
.basemap-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.mission-row,
.asset-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 7px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  cursor: pointer;
}

.mission-row:hover,
.asset-row:hover {
  border-color: var(--border-strong);
}

.asset-row.muted {
  opacity: 0.62;
}

.asset-actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.title-right-group {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.clear-saved-btn {
  height: 20px;
  padding: 0 6px;
  font-size: 10.5px;
}

.server-picker-box {
  margin-top: 9px;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
}

.server-picker-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 6px;
}

.server-picker-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
}

.server-mission-option {
  width: 100%;
  text-align: left;
}

.mission-row.active {
  border-color: var(--border-accent);
  background: var(--accent-soft);
}

.mission-row-meta {
  min-width: 0;
}

.mission-row-name,
.asset-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mission-row-sub,
.asset-sub {
  font-size: 11px;
  color: var(--text-secondary);
}

.card-heading {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.card-desc {
  font-size: 11px;
  color: var(--text-secondary);
  margin-top: 2px;
}

.full-btn {
  width: 100%;
}

/* Even 2-column grid guarantees zero horizontal overflow inside the 288px sidebar */
.btn-row {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.btn-row.single {
  grid-template-columns: 1fr;
}

.btn-row > .btn {
  width: 100%;
  min-width: 0;
  padding: 0 6px;
  overflow: hidden;
}

.btn-row > .btn > span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.custom-row {
  display: flex;
  gap: 6px;
}

.search-inline-row {
  display: flex;
  gap: 6px;
}

.search-inline-row > .input {
  flex: 1;
  min-width: 0;
}

.search-go-btn {
  flex-shrink: 0;
  padding: 0 11px;
}

.location-hit-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 6px;
}

.location-hit-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  padding: 6px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  color: var(--text-primary);
  font-size: 11.5px;
  text-align: left;
}

.location-hit-btn:hover {
  border-color: var(--border-accent);
  background: var(--bg-hover);
}

.location-hit-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.location-hit-coord {
  font-size: 10px;
  color: var(--text-muted);
  flex-shrink: 0;
}

.stack-btns {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dem-meta {
  margin-top: 7px;
  font-size: 11px;
  color: var(--success);
  overflow-wrap: anywhere;
  word-break: break-word;
}

.empty-note {
  font-size: 11.5px;
  color: var(--text-muted);
  padding: 6px 2px;
}

.basemap-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  width: 100%;
  padding: 8px 9px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  color: var(--text-primary);
  font-size: 12px;
  text-align: left;
}

.basemap-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.basemap-item.active {
  border-color: var(--border-accent);
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}

.custom-map-box {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--border-subtle);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}

@media (max-width: 900px) {
  .left-sidebar {
    position: fixed;
    top: var(--header-h);
    bottom: 0;
    left: 0;
    width: min(304px, 88vw);
    z-index: 38;
    box-shadow: var(--shadow-lg);
    transform: translateX(-100%);
  }
  .left-sidebar.open {
    width: min(304px, 88vw);
    transform: translateX(0);
  }
  .left-sidebar:not(.open) {
    width: min(304px, 88vw);
    pointer-events: none;
  }
}
</style>
