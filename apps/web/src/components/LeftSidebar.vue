<script setup lang="ts">
import { ref } from 'vue';
import type { BuiltInBasemapId } from '@open-wayline/sdk/protocol';
import { locale, messages } from '../i18n';
import { BASEMAP_OPTIONS } from '../cesium/offlineImagery';
import { CAMPUS_SAMPLE_PRESETS } from '../data/sampleMissions';
import {
  addDemoNfzNearCampus, basemapConfig, clearElevationGrid, clearInactiveSavedMissions, createNewMission,
  dismissServerMissions, elevationGrid, focusLoadedAsset, getSceneController, importNfzGeoJsonFile,
  interactionTool, leftDrawerOpen, leftTab, load3DTilesUrl, loadCampusSample, loadGeoTiffFile, loadLocalGltf,
  loadMissionIntoEditor, loadSampleCampusDem, loadedAssets, mission, nfzs, pullMissionsFromLocalServer,
  pushMissionToLocalServer, removeLoadedAsset, removeNfz, removeSavedMission, saveAllServerMissionsLocally,
  savedMissions, selectServerMission, serverConnected, serverMissions, serverUrl, setBasemap,
  showDemoCampus, toggleDemoCampus, toggleDrawingTool, toggleLoadedAssetVisibility, type LeftTab,
} from '../store/studioStore';
import AppIcon, { type IconName } from './AppIcon.vue';

const tilesUrlInput = ref('');
const tilesNameInput = ref('');
const tilesLoading = ref(false);
const customMapUrl = ref('');
const customMapScheme = ref<'xyz' | 'tms'>('xyz');
const gltfInputRef = ref<HTMLInputElement | null>(null);
const demInputRef = ref<HTMLInputElement | null>(null);
const nfzInputRef = ref<HTMLInputElement | null>(null);

const TABS: ReadonlyArray<{ id: LeftTab; icon: IconName; labelKey: 'tabMissions' | 'tabModels' | 'tabNfz' | 'tabMap' }> = [
  { id: 'missions', icon: 'route', labelKey: 'tabMissions' },
  { id: 'models', icon: 'building', labelKey: 'tabModels' },
  { id: 'nfz', icon: 'shield', labelKey: 'tabNfz' },
  { id: 'map', icon: 'map', labelKey: 'tabMap' },
];

async function handleLoad3DTiles(): Promise<void> {
  const url = tilesUrlInput.value.trim();
  if (!url) return;
  tilesLoading.value = true;
  try {
    if (await load3DTilesUrl(url, tilesNameInput.value.trim() || undefined, false)) {
      tilesUrlInput.value = '';
      tilesNameInput.value = '';
    }
  } finally {
    tilesLoading.value = false;
  }
}

async function onFilePick(ev: Event, handler: (file: File) => unknown): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) await handler(file);
  input.value = '';
}

function selectBasemapProvider(provider: BuiltInBasemapId): void {
  setBasemap(
    provider === 'custom'
      ? {
          provider: 'custom',
          url: customMapUrl.value.trim() || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
          scheme: customMapScheme.value,
        }
      : { provider },
  );
}

function applyCustomBasemap(): void {
  const url = customMapUrl.value.trim();
  if (url) setBasemap({ provider: 'custom', url, scheme: customMapScheme.value });
}

const flyToCampus = () => getSceneController()?.flyToCampus(0.8);
</script>

<template>
  <aside
    class="side-drawer left-sidebar" :class="{ open: leftDrawerOpen }"
    data-testid="left-sidebar" :aria-label="messages.left.regionAria"
  >
    <div class="sidebar-tabs">
      <button
        v-for="tab in TABS" :key="tab.id" type="button" class="tab-btn"
        :class="{ active: leftTab === tab.id }" :data-testid="`left-tab-${tab.id}`"
        @click="leftTab = tab.id"
      >
        <AppIcon :name="tab.icon" :size="14" />
        <span>{{ messages.left[tab.labelKey] }}</span>
      </button>
    </div>

    <div class="panel-scroll">
      <template v-if="leftTab === 'missions'">
        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.left.samplePresets }}</span>
            <button type="button" class="btn btn-sm btn-primary" data-testid="btn-new-mission" @click="createNewMission('waypoint')">
              <AppIcon name="plus" :size="12" />{{ messages.left.newMission }}
            </button>
          </div>
          <div class="list-stack">
            <button
              v-for="p in CAMPUS_SAMPLE_PRESETS" :key="p.type" type="button"
              class="list-item preset-chip" :class="{ active: mission.type === p.type }"
              :data-testid="`preset-${p.type}`" @click="loadCampusSample(p.type)"
            >
              <span class="preset-tag mono">{{ locale === 'zh' ? p.tagZh : p.tag }}</span>
              <span class="preset-name truncate">{{ locale === 'zh' ? p.labelZh : p.labelEn }}</span>
            </button>
          </div>
        </div>

        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.left.savedMissions }}</span>
            <div class="title-right-group">
              <button
                v-if="savedMissions.length > 1" type="button" class="btn btn-ghost btn-sm clear-saved-btn"
                :title="messages.left.clearSavedMissionsTitle" :aria-label="messages.left.clearSavedMissionsTitle"
                data-testid="btn-clear-saved-missions" @click="clearInactiveSavedMissions"
              >
                {{ messages.left.clearSavedMissions }}
              </button>
              <span class="badge badge-info mono">{{ savedMissions.length }}</span>
            </div>
          </div>
          <div class="list-stack" data-testid="saved-missions-list">
            <div
              v-for="item in savedMissions" :key="item.id" class="list-item"
              :class="{ active: item.id === mission.id }" @click="loadMissionIntoEditor(item, true)"
            >
              <div class="row-meta">
                <div class="row-name truncate">{{ item.name }}</div>
                <div class="row-sub">{{ messages.modes[item.type] }} · {{ item.droneId.toUpperCase() }}</div>
              </div>
              <button
                type="button" class="btn btn-ghost btn-icon btn-sm"
                :title="messages.left.deleteMission" :aria-label="messages.left.deleteMission"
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
            <span class="badge" :class="serverConnected ? 'badge-pass' : 'badge-info'" data-testid="server-sync-badge">
              {{ serverConnected ? messages.left.serverConnected : messages.left.serverOffline }}
            </span>
          </div>
          <div class="field-group">
            <label class="field-label">{{ messages.left.serverUrl }}</label>
            <input v-model="serverUrl" class="input mono" type="url" />
          </div>
          <div class="btn-row">
            <button type="button" class="btn btn-sm" data-testid="btn-server-push" @click="pushMissionToLocalServer">
              <AppIcon name="server" :size="12" /><span>{{ messages.left.syncPush }}</span>
            </button>
            <button type="button" class="btn btn-sm" data-testid="btn-server-pull" @click="pullMissionsFromLocalServer">
              <AppIcon name="download" :size="12" /><span>{{ messages.left.syncPull }}</span>
            </button>
          </div>

          <div v-if="serverMissions.length > 0" class="server-picker-box" data-testid="server-mission-picker">
            <div class="server-picker-head">
              <span class="server-picker-title">{{ messages.left.serverCatalogTitle }} ({{ serverMissions.length }})</span>
              <div class="title-right-group">
                <button
                  v-if="serverMissions.length > 1" type="button" class="btn btn-ghost btn-sm clear-saved-btn"
                  data-testid="btn-server-import-all" @click="saveAllServerMissionsLocally"
                >
                  {{ messages.left.serverImportAll }}
                </button>
                <button
                  type="button" class="btn btn-ghost btn-icon btn-sm"
                  :title="messages.left.serverCloseCatalog" :aria-label="messages.left.serverCloseCatalog"
                  data-testid="btn-server-close-picker" @click="dismissServerMissions"
                >
                  <AppIcon name="x" :size="12" />
                </button>
              </div>
            </div>
            <div class="list-stack">
              <button
                v-for="srv in serverMissions" :key="srv.id" type="button" class="list-item"
                :class="{ active: srv.id === mission.id }" :data-testid="`server-mission-item-${srv.id}`"
                @click="selectServerMission(srv)"
              >
                <div class="row-meta">
                  <div class="row-name truncate">{{ srv.name }}</div>
                  <div class="row-sub">{{ messages.modes[srv.type] }} · {{ srv.droneId.toUpperCase() }}</div>
                </div>
                <AppIcon name="download" :size="13" />
              </button>
            </div>
          </div>
        </div>
      </template>

      <template v-else-if="leftTab === 'models'">
        <div class="section-card">
          <div class="toggle-row">
            <div>
              <div class="card-heading">{{ messages.left.demoCampus }}</div>
              <div class="card-desc">{{ messages.left.demoCampusDesc }}</div>
            </div>
            <button type="button" class="switch" role="switch" :aria-checked="showDemoCampus" data-testid="toggle-demo-campus" @click="toggleDemoCampus()" />
          </div>
          <button type="button" class="btn btn-sm full-btn" style="margin-top: 8px" data-testid="btn-fly-campus" @click="flyToCampus">
            <AppIcon name="building" :size="13" />{{ messages.left.flyToCampus }}
          </button>
        </div>

        <div class="section-card">
          <div class="section-title">{{ messages.left.tiles3dTitle }}</div>
          <div class="field-group">
            <input v-model="tilesUrlInput" class="input mono" type="url" :placeholder="messages.left.tiles3dPlaceholder" data-testid="input-3dtiles-url" />
          </div>
          <div class="field-group">
            <input v-model="tilesNameInput" class="input" type="text" :placeholder="messages.left.tiles3dLabelPlaceholder" />
          </div>
          <button
            type="button" class="btn btn-primary btn-sm full-btn"
            :disabled="tilesLoading || !tilesUrlInput.trim()" data-testid="btn-load-3dtiles"
            @click="handleLoad3DTiles"
          >
            <AppIcon name="cube" :size="13" />{{ messages.left.load3dTiles }}
          </button>
        </div>

        <div class="section-card">
          <div class="section-title">{{ messages.left.gltfTitle }}</div>
          <input ref="gltfInputRef" type="file" accept=".glb,.gltf" class="sr-only" @change="onFilePick($event, loadLocalGltf)" />
          <button type="button" class="btn btn-sm full-btn" @click="gltfInputRef?.click()">
            <AppIcon name="upload" :size="13" />{{ messages.left.uploadGltf }}
          </button>
        </div>

        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.left.demTitle }}</span>
            <span v-if="elevationGrid" class="badge badge-pass">{{ messages.left.demLoaded }}</span>
          </div>
          <input ref="demInputRef" type="file" accept=".tif,.tiff" class="sr-only" data-testid="input-geotiff" @change="onFilePick($event, loadGeoTiffFile)" />
          <div class="btn-row" :class="{ single: !elevationGrid }">
            <button type="button" class="btn btn-sm" @click="demInputRef?.click()">
              <AppIcon name="mountain" :size="13" /><span>{{ messages.left.uploadDem }}</span>
            </button>
            <button v-if="elevationGrid" type="button" class="btn btn-sm btn-danger" @click="clearElevationGrid">{{ messages.left.demClear }}</button>
          </div>
          <button type="button" class="btn btn-sm full-btn" style="margin-top: 6px" data-testid="btn-load-sample-dem" @click="loadSampleCampusDem">
            <AppIcon name="sparkles" :size="12" />{{ messages.left.loadSampleDem }}
          </button>
          <div v-if="elevationGrid" class="dem-meta mono">
            {{ elevationGrid.sourceName || 'GeoTIFF DEM' }} · {{ elevationGrid.width }}×{{ elevationGrid.height }}
          </div>
        </div>

        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.left.loadedAssets }}</span>
            <span class="badge badge-info mono">{{ loadedAssets.length }}</span>
          </div>
          <div v-if="loadedAssets.length === 0" class="empty-note">{{ messages.left.noAssets }}</div>
          <div v-else class="list-stack">
            <div
              v-for="asset in loadedAssets" :key="asset.id" class="list-item"
              :class="{ muted: !asset.visible }" :title="messages.left.flyToAsset"
              :data-testid="`asset-row-${asset.id}`" @click="focusLoadedAsset(asset)"
            >
              <div class="row-meta">
                <div class="row-name truncate">{{ asset.name }}</div>
                <div class="row-sub mono">{{ asset.kind.toUpperCase() }}</div>
              </div>
              <div class="asset-actions" @click.stop>
                <button type="button" class="btn btn-ghost btn-icon btn-sm" :title="messages.left.flyToAsset" :aria-label="messages.left.flyToAsset" data-testid="btn-asset-fly" @click="focusLoadedAsset(asset)">
                  <AppIcon name="target" :size="13" />
                </button>
                <button
                  type="button" class="btn btn-ghost btn-icon btn-sm"
                  :title="asset.visible ? messages.left.hideAsset : messages.left.showAsset"
                  :aria-label="asset.visible ? messages.left.hideAsset : messages.left.showAsset"
                  data-testid="btn-asset-visibility" @click="toggleLoadedAssetVisibility(asset.id)"
                >
                  <AppIcon :name="asset.visible ? 'eye' : 'eyeOff'" :size="13" />
                </button>
                <button type="button" class="btn btn-ghost btn-icon btn-sm" :title="messages.left.removeAsset" :aria-label="messages.left.removeAsset" data-testid="btn-asset-remove" @click="removeLoadedAsset(asset)">
                  <AppIcon name="trash" :size="13" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </template>

      <template v-else-if="leftTab === 'nfz'">
        <div class="section-card">
          <div class="section-title">
            <span>{{ messages.left.nfzTitle }}</span>
            <span class="badge" :class="nfzs.length ? 'badge-error' : 'badge-info'">{{ nfzs.length }}</span>
          </div>
          <input ref="nfzInputRef" type="file" accept=".geojson,.json" class="sr-only" data-testid="input-nfz-geojson" @change="onFilePick($event, importNfzGeoJsonFile)" />
          <div class="stack-btns">
            <button
              type="button" class="btn btn-sm full-btn"
              :class="interactionTool === 'drawNfz' ? 'btn-primary' : ''"
              data-testid="btn-draw-nfz" @click="toggleDrawingTool('drawNfz')"
            >
              <AppIcon name="shield" :size="13" />{{ interactionTool === 'drawNfz' ? messages.left.stopDraw : messages.left.drawNfz }}
            </button>
            <button type="button" class="btn btn-sm btn-danger full-btn" data-testid="btn-add-demo-nfz" @click="addDemoNfzNearCampus">
              <AppIcon name="alert" :size="13" />{{ messages.left.addDemoNfz }}
            </button>
            <button type="button" class="btn btn-sm full-btn" @click="nfzInputRef?.click()">
              <AppIcon name="upload" :size="13" />{{ messages.left.importNfzGeoJson }}
            </button>
          </div>
        </div>

        <div class="section-card">
          <div v-if="nfzs.length === 0" class="empty-note">{{ messages.left.noNfz }}</div>
          <div v-else class="list-stack">
            <div v-for="z in nfzs" :key="z.id" class="list-item">
              <div class="row-meta">
                <div class="row-name truncate">{{ z.name }}</div>
                <div class="row-sub mono">{{ z.polygon.length }} {{ messages.left.nfzPtsSuffix }} · {{ z.minAltM ?? 0 }}–{{ z.maxAltM ?? 150 }}m</div>
              </div>
              <button
                type="button" class="btn btn-ghost btn-icon btn-sm"
                :title="messages.left.removeNfz" :aria-label="messages.left.removeNfz"
                data-testid="btn-remove-nfz" @click="removeNfz(z.id)"
              >
                <AppIcon name="trash" :size="13" />
              </button>
            </div>
          </div>
        </div>
      </template>

      <template v-else-if="leftTab === 'map'">
        <div class="section-card">
          <div class="section-title">{{ messages.left.basemapTitle }}</div>
          <div class="list-stack">
            <button
              v-for="opt in BASEMAP_OPTIONS" :key="opt.id" type="button" class="list-item basemap-item"
              :class="{ active: basemapConfig.provider === opt.id }" :data-testid="`basemap-${opt.id}`"
              @click="selectBasemapProvider(opt.id)"
            >
              <span class="truncate">{{ messages.left[opt.labelKey] }}</span>
              <span v-if="opt.offline" class="badge badge-pass">{{ messages.left.basemapOfflineBadge }}</span>
            </button>
          </div>
          <div v-if="basemapConfig.provider === 'custom'" class="custom-map-box">
            <div class="field-group">
              <input v-model="customMapUrl" class="input mono" type="url" :placeholder="messages.left.customUrlPlaceholder" />
            </div>
            <div class="custom-row">
              <select v-model="customMapScheme" class="select" style="width: 84px">
                <option value="xyz">XYZ</option>
                <option value="tms">TMS</option>
              </select>
              <button type="button" class="btn btn-primary btn-sm" style="flex: 1" @click="applyCustomBasemap">{{ messages.left.applyCustom }}</button>
            </div>
          </div>
        </div>
      </template>
    </div>
  </aside>
</template>

<style scoped>
.left-sidebar {
  --drawer-w: var(--left-w); --drawer-mob-w: min(304px, 88vw); --drawer-off: -100%;
  border-right: 1px solid var(--border-subtle); left: 0;
}
.sidebar-tabs {
  display: grid; grid-template-columns: repeat(4, 1fr); gap: 2px; padding: 6px;
  border-bottom: 1px solid var(--border-subtle); background: var(--bg-elevated);
}
.tab-btn {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3px;
  padding: 6px 2px; border: 1px solid transparent; border-radius: var(--radius-sm);
  background: transparent; color: var(--text-secondary); font-size: 10.5px; font-weight: 600;
}
.tab-btn:hover { color: var(--text-primary); background: var(--bg-hover); }
.tab-btn.active { color: var(--accent); background: var(--accent-soft); border-color: var(--border-accent); }
.preset-chip { justify-content: flex-start; gap: 8px; }
.preset-tag { font-size: 10px; font-weight: 700; padding: 2px 5px; border-radius: 4px; background: var(--bg-elevated); color: var(--accent); flex-shrink: 0; }
.preset-name { font-size: 12px; color: var(--text-primary); }
.list-item.muted { opacity: 0.62; }
.row-meta { min-width: 0; }
.row-name { font-size: 12px; font-weight: 600; color: var(--text-primary); }
.row-sub { font-size: 11px; color: var(--text-secondary); }
.asset-actions, .title-right-group { display: inline-flex; align-items: center; gap: 2px; flex-shrink: 0; }
.title-right-group { gap: 5px; }
.clear-saved-btn { height: 20px; padding: 0 6px; font-size: 10.5px; }
.server-picker-box, .custom-map-box { margin-top: 9px; padding-top: 8px; border-top: 1px solid var(--border-subtle); }
.server-picker-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 6px; }
.server-picker-title { font-size: 11px; font-weight: 600; color: var(--text-secondary); }
.card-heading { font-size: 12.5px; font-weight: 600; color: var(--text-primary); }
.card-desc { font-size: 11px; color: var(--text-secondary); margin-top: 2px; }
.custom-row { display: flex; gap: 6px; }
.dem-meta { margin-top: 7px; font-size: 11px; color: var(--success); overflow-wrap: anywhere; word-break: break-word; }
.empty-note { font-size: 11.5px; color: var(--text-muted); padding: 6px 2px; }
.basemap-item { padding: 8px 9px; font-size: 12px; }
.basemap-item.active { color: var(--accent); font-weight: 600; }
</style>
