<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { locale, messages } from '../i18n';
import { localizeDjiComplianceIssue } from '../i18n/safetyI18n';
import {
  activeWaypoints, canExportKmz, djiCompliance, djiStrictMode, importKmzFile,
  kmzBytes, kmzModalOpen, setDjiStrictMode, templateKml, triggerUiKmzExport, waylinesWpml,
} from '../store/studioStore';
import AppIcon from './AppIcon.vue';

const MAX_HIGHLIGHT_LINES = 260, MAX_HIGHLIGHT_CHARS = 42_000;
const RAW_LINE_H = 18, RAW_OVERSCAN = 16, MAX_VIRTUAL_SCROLL_PX = 10_000_000;

const activeTab = ref<'template' | 'waylines'>('template');
const showFullRaw = ref(false);
const copied = ref(false);
const dropActive = ref(false);
const fileInputRef = ref<HTMLInputElement | null>(null);
const rawViewerRef = ref<HTMLElement | null>(null);
const rawScrollTop = ref(0);
const rawViewportH = ref(504);
let rawResizeObserver: ResizeObserver | null = null;
let cachedRawRef = '';
let cachedLineStarts: Int32Array | null = null;

const syncRawViewportH = () => { const h = rawViewerRef.value?.clientHeight ?? 0; if (h > 0) rawViewportH.value = h; };
const disconnectObserver = () => { rawResizeObserver?.disconnect(); rawResizeObserver = null; };
onBeforeUnmount(disconnectObserver);

watch([activeTab, kmzModalOpen], () => { showFullRaw.value = false; rawScrollTop.value = 0; disconnectObserver(); });
watch(showFullRaw, (showing) => {
  rawScrollTop.value = 0;
  disconnectObserver();
  if (rawViewerRef.value) rawViewerRef.value.scrollTop = 0;
  if (!showing) return;
  void nextTick(() => {
    syncRawViewportH();
    if (rawViewerRef.value && typeof ResizeObserver !== 'undefined') {
      rawResizeObserver = new ResizeObserver(syncRawViewportH);
      rawResizeObserver.observe(rawViewerRef.value);
    }
  });
});

const activeXml = computed(() => (activeTab.value === 'template' ? templateKml.value : waylinesWpml.value));
const sizeKb = computed(() => `${((kmzBytes.value?.byteLength ?? 0) / 1024).toFixed(2)} KB`);

const complianceSummaryText = computed(() => {
  const rep = djiCompliance.value;
  return rep
    ? messages.value.kmz.complianceChecks
        .replace('{passed}', String(rep.passedRules))
        .replace('{total}', String(rep.checkedRules))
        .replace('{score}', String(rep.score))
    : '';
});

const localizedComplianceIssues = computed(() =>
  (djiCompliance.value?.issues ?? []).map((raw, idx) => ({
    key: `${raw.ruleId}-${raw.waypointIndex ?? 'all'}-${idx}`,
    raw,
    text: localizeDjiComplianceIssue(raw, locale.value),
  })),
);

function countLinesFast(raw: string, start = 0, init = 1): number {
  let count = init, idx = raw.indexOf('\n', start);
  while (idx !== -1) { count += 1; idx = raw.indexOf('\n', idx + 1); }
  return count;
}

const previewMeta = computed(() => {
  if (!kmzModalOpen.value) return { isTruncated: false, shownLines: 0, totalLines: 0, previewSlice: '' };
  const raw = activeXml.value || messages.value.kmz.compilingPlaceholder;
  let linesFound = 1, pos = 0, cutOffset = -1;
  while (linesFound <= MAX_HIGHLIGHT_LINES) {
    const nl = raw.indexOf('\n', pos);
    if (nl === -1) break;
    if (linesFound === MAX_HIGHLIGHT_LINES) { cutOffset = nl; break; }
    linesFound += 1;
    pos = nl + 1;
    if (pos >= MAX_HIGHLIGHT_CHARS) { cutOffset = MAX_HIGHLIGHT_CHARS; break; }
  }
  if (cutOffset === -1 && raw.length <= MAX_HIGHLIGHT_CHARS) {
    return { isTruncated: false, shownLines: linesFound, totalLines: linesFound, previewSlice: raw };
  }
  const finalCut = cutOffset !== -1 ? Math.min(cutOffset, MAX_HIGHLIGHT_CHARS) : MAX_HIGHLIGHT_CHARS;
  const previewSlice = raw.slice(0, finalCut);
  const shownLines = countLinesFast(previewSlice, 0, 1);
  const totalLines = cutOffset !== -1 && finalCut === cutOffset
    ? countLinesFast(raw, cutOffset + 1, MAX_HIGHLIGHT_LINES + 1)
    : countLinesFast(raw, finalCut, shownLines);
  return { isTruncated: true, shownLines, totalLines, previewSlice };
});

function getLineStarts(raw: string): Int32Array {
  if (raw === cachedRawRef && cachedLineStarts) return cachedLineStarts;
  const totalLines = countLinesFast(raw, 0, 1);
  const starts = new Int32Array(totalLines + 1);
  starts[0] = 0;
  let lineIdx = 1, pos = raw.indexOf('\n', 0);
  while (pos !== -1) { starts[lineIdx++] = pos + 1; pos = raw.indexOf('\n', pos + 1); }
  starts[totalLines] = raw.length + 1;
  cachedRawRef = raw;
  cachedLineStarts = starts;
  return starts;
}

function onRawScroll(ev: Event): void {
  const el = ev.target as HTMLElement;
  rawScrollTop.value = el.scrollTop;
  if (el.clientHeight > 0 && el.clientHeight !== rawViewportH.value) rawViewportH.value = el.clientHeight;
}

const virtualRawWindow = computed(() => {
  const raw = activeXml.value;
  if (!kmzModalOpen.value || !showFullRaw.value || !raw) return { totalHeightPx: 0, offsetTopPx: 0, textChunk: '' };
  const starts = getLineStarts(raw), totalLines = starts.length - 1;
  const naturalH = totalLines * RAW_LINE_H, viewH = Math.max(RAW_LINE_H, rawViewportH.value);
  const clamped = naturalH > MAX_VIRTUAL_SCROLL_PX;
  const totalHeightPx = clamped ? MAX_VIRTUAL_SCROLL_PX : naturalH;
  const maxVirtualTop = Math.max(0, naturalH - viewH);
  const virtualTop = clamped
    ? Math.min(1, Math.max(0, rawScrollTop.value / Math.max(1, totalHeightPx - viewH))) * maxVirtualTop
    : Math.min(Math.max(0, rawScrollTop.value), maxVirtualTop);
  const first = Math.floor(virtualTop / RAW_LINE_H);
  const startLine = Math.max(0, first - RAW_OVERSCAN);
  const endLine = Math.min(totalLines, first + Math.ceil(viewH / RAW_LINE_H) + 2 + RAW_OVERSCAN);
  const charStart = starts[startLine] ?? 0;
  const charEnd = Math.min(raw.length, Math.max(charStart, (starts[endLine] ?? raw.length + 1) - 1));
  const offsetTopPx = clamped
    ? Math.max(0, Math.round(rawScrollTop.value - (virtualTop - startLine * RAW_LINE_H)))
    : startLine * RAW_LINE_H;
  return { totalHeightPx, offsetTopPx, textChunk: raw.slice(charStart, charEnd) };
});

const highlightedPreview = computed(() => {
  if (!kmzModalOpen.value || showFullRaw.value) return '';
  return previewMeta.value.previewSlice
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(
      /(&lt;\/?)([a-zA-Z0-9_:-]+)([^&]*?)(\/?&gt;)/g,
      (_m, open: string, tag: string, attrs: string, close: string) => {
        const styled = attrs.replace(
          /([a-zA-Z0-9_:-]+)=("[^"]*")/g,
          '<span class="xml-attr">$1</span>=<span class="xml-val">$2</span>',
        );
        return `<span class="xml-punct">${open}</span><span class="xml-tag">${tag}</span>${styled}<span class="xml-punct">${close}</span>`;
      },
    );
});

const truncationText = computed(() =>
  messages.value.kmz.truncatedNotice
    .replace('{shown}', String(previewMeta.value.shownLines))
    .replace('{total}', String(previewMeta.value.totalLines)),
);

const exportBtnTitle = computed(() =>
  activeWaypoints.value.length === 0
    ? messages.value.toast.kmzEmptyError
    : !canExportKmz.value
      ? messages.value.toast.kmzInsufficientWaypointsError
      : messages.value.kmz.exportBtn,
);

async function copyXml(): Promise<void> {
  if (!activeXml.value) return;
  try {
    await navigator.clipboard.writeText(activeXml.value);
    copied.value = true;
    window.setTimeout(() => { copied.value = false; }, 1500);
  } catch { /* ignore clipboard restrictions */ }
}

async function onFileSelected(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  if (input.files?.[0]) await importKmzFile(input.files[0]);
  input.value = '';
}

async function onDropKmz(ev: DragEvent): Promise<void> {
  dropActive.value = false;
  if (ev.dataTransfer?.files?.[0]) await importKmzFile(ev.dataTransfer.files[0]);
}
</script>

<template>
  <div v-if="kmzModalOpen" class="modal-backdrop" data-testid="kmz-inspector-modal" @click.self="kmzModalOpen = false">
    <div class="modal-card" role="dialog" aria-modal="true" :aria-label="messages.kmz.title">
      <header class="modal-header">
        <div>
          <h2 class="modal-title">{{ messages.kmz.title }}</h2>
          <p class="modal-sub">{{ messages.kmz.subtitle }}</p>
        </div>
        <button
          type="button" class="btn btn-ghost btn-icon" :title="messages.kmz.close"
          :aria-label="messages.kmz.close" data-testid="btn-close-kmz-modal" @click="kmzModalOpen = false"
        >
          <AppIcon name="x" :size="16" />
        </button>
      </header>

      <div class="compliance-panel" data-testid="dji-compliance-panel">
        <div class="strict-row">
          <div class="strict-copy">
            <span class="strict-label">{{ messages.kmz.strictModeLabel }}</span>
            <span class="strict-hint">{{ messages.kmz.strictModeHint }}</span>
          </div>
          <button
            type="button" class="switch" role="switch" :aria-checked="djiStrictMode"
            :aria-label="messages.kmz.strictModeLabel" data-testid="toggle-dji-strict-mode"
            @click="setDjiStrictMode(!djiStrictMode)"
          />
        </div>

        <div v-if="djiCompliance" class="compliance-status-row">
          <div class="compliance-left">
            <span class="badge" :class="djiCompliance.compliant ? 'badge-pass' : 'badge-error'" data-testid="dji-compliance-badge">
              <AppIcon :name="djiCompliance.compliant ? 'shield' : 'alert'" :size="12" />
              {{ djiCompliance.compliant ? messages.kmz.compliancePass : messages.kmz.complianceFail }}
            </span>
            <span class="compliance-meta mono" data-testid="dji-compliance-score">{{ complianceSummaryText }}</span>
          </div>
          <span v-if="localizedComplianceIssues.length === 0" class="compliance-clean">{{ messages.kmz.complianceAllClean }}</span>
        </div>

        <div v-if="localizedComplianceIssues.length > 0" class="compliance-issues">
          <div
            v-for="item in localizedComplianceIssues" :key="item.key"
            class="compliance-issue-row" :class="`sev-${item.raw.severity}`" data-testid="dji-compliance-issue"
          >
            <span class="badge" :class="item.raw.severity === 'error' ? 'badge-error' : 'badge-warn'">{{ item.text.ruleLabel }}</span>
            <span class="issue-loc mono">{{ item.text.locationLabel }}</span>
            <span class="issue-msg">{{ item.text.message }}</span>
          </div>
        </div>
      </div>

      <div class="modal-toolbar">
        <div class="file-tabs">
          <button
            type="button" class="file-tab mono" :class="{ active: activeTab === 'template' }"
            data-testid="kmz-tab-template" @click="activeTab = 'template'"
          >
            {{ messages.kmz.tabTemplate }}
          </button>
          <button
            type="button" class="file-tab mono" :class="{ active: activeTab === 'waylines' }"
            data-testid="kmz-tab-waylines" @click="activeTab = 'waylines'"
          >
            {{ messages.kmz.tabWaylines }}
          </button>
        </div>
        <div class="toolbar-actions">
          <span class="badge badge-info mono">{{ messages.kmz.sizeLabel }}: {{ sizeKb }}</span>
          <button type="button" class="btn btn-sm" :disabled="!activeXml" data-testid="btn-copy-xml" @click="copyXml">
            <AppIcon :name="copied ? 'check' : 'copy'" :size="12" />{{ copied ? messages.kmz.copied : messages.kmz.copyXml }}
          </button>
          <button
            type="button" class="btn btn-sm btn-primary" :disabled="!canExportKmz"
            :title="exportBtnTitle" data-testid="btn-modal-export-kmz" @click="triggerUiKmzExport"
          >
            <AppIcon name="download" :size="12" />{{ messages.kmz.exportBtn }}
          </button>
        </div>
      </div>

      <div v-if="previewMeta.isTruncated" class="truncation-bar" data-testid="kmz-truncation-bar">
        <span>{{ truncationText }}</span>
        <button type="button" class="btn btn-sm" data-testid="btn-toggle-full-xml" @click="showFullRaw = !showFullRaw">
          {{ showFullRaw ? messages.kmz.showPreview : messages.kmz.showFullRaw }}
        </button>
      </div>

      <pre v-if="!showFullRaw" class="xml-viewer mono" data-testid="kmz-xml-content"><code v-html="highlightedPreview" /></pre>
      <div v-else ref="rawViewerRef" class="xml-viewer xml-viewer-virtual mono" data-testid="kmz-xml-content" @scroll.passive="onRawScroll">
        <div class="xml-virtual-sizer" :style="{ height: `${virtualRawWindow.totalHeightPx}px`, paddingTop: `${virtualRawWindow.offsetTopPx}px` }">
          <pre class="xml-virtual-chunk mono">{{ virtualRawWindow.textChunk }}</pre>
        </div>
      </div>

      <div
        class="import-dropzone" :class="{ active: dropActive }"
        @dragover.prevent="dropActive = true" @dragleave.prevent="dropActive = false"
        @drop.prevent="onDropKmz" @click="fileInputRef?.click()"
      >
        <input ref="fileInputRef" type="file" accept=".kmz" class="sr-only" @change="onFileSelected" />
        <AppIcon name="upload" :size="15" />
        <span>{{ messages.kmz.importDrop }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-backdrop {
  position: fixed; inset: 0; background: var(--bg-backdrop);
  display: flex; align-items: center; justify-content: center; padding: 16px; z-index: 60;
}
.modal-card {
  width: min(940px, 100%); max-height: 90vh; display: flex; flex-direction: column;
  background: var(--bg-modal); border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg); box-shadow: var(--shadow-lg); overflow: hidden;
}
.modal-header {
  display: flex; align-items: center; justify-content: space-between;
  padding: 12px 16px; border-bottom: 1px solid var(--border-subtle);
}
.modal-title { margin: 0; font-size: 15px; font-weight: 700; }
.modal-sub { margin: 2px 0 0 0; font-size: 11.5px; color: var(--text-secondary); }
.compliance-panel {
  display: flex; flex-direction: column; gap: 8px; padding: 10px 14px;
  background: var(--bg-surface); border-bottom: 1px solid var(--border-subtle);
}
.strict-row, .compliance-status-row, .modal-toolbar, .truncation-bar {
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
}
.strict-row { flex-wrap: nowrap; gap: 12px; }
.strict-copy { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.strict-label { font-size: 12.5px; font-weight: 600; color: var(--text-primary); }
.strict-hint, .issue-msg { font-size: 11px; color: var(--text-secondary); }
.compliance-left, .file-tabs, .toolbar-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.compliance-left { gap: 8px; }
.compliance-meta { font-size: 11.5px; font-weight: 600; color: var(--text-primary); }
.compliance-clean { font-size: 11px; color: var(--success); }
.compliance-issues { display: flex; flex-direction: column; gap: 5px; max-height: 96px; overflow-y: auto; }
.compliance-issue-row {
  display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 5px 8px;
  border-radius: var(--radius-sm); border: 1px solid var(--row-border, var(--border-subtle));
  background: var(--bg-elevated); font-size: 11.5px;
}
.issue-loc { font-size: 10.5px; color: var(--text-muted); }
.modal-toolbar { padding: 8px 14px; background: var(--bg-elevated); border-bottom: 1px solid var(--border-subtle); }
.truncation-bar {
  padding: 6px 14px; background: var(--accent-soft);
  border-bottom: 1px solid var(--border-accent); color: var(--text-primary); font-size: 11.5px;
}
.file-tab {
  height: 28px; padding: 0 10px; border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle); background: var(--bg-input);
  color: var(--text-secondary); font-size: 11.5px; font-weight: 600;
}
.file-tab.active { border-color: var(--border-accent); background: var(--accent-soft); color: var(--accent); }
.xml-viewer {
  flex: 1; min-height: 180px; max-height: 44vh; margin: 0; padding: 12px 14px;
  overflow: auto; background: var(--bg-input); font-size: 11.5px; line-height: 1.5; color: var(--text-primary);
}
.xml-viewer-virtual { padding: 8px 14px; }
.xml-virtual-sizer { box-sizing: border-box; }
.xml-virtual-chunk { margin: 0; font-size: 11.5px; line-height: 18px; white-space: pre; }
.xml-viewer :deep(.xml-tag) { color: var(--accent); }
.xml-viewer :deep(.xml-attr) { color: var(--warning); }
.xml-viewer :deep(.xml-val) { color: var(--success); }
.xml-viewer :deep(.xml-punct) { color: var(--text-muted); }
.import-dropzone {
  display: flex; align-items: center; justify-content: center; gap: 8px; margin: 10px 14px 12px;
  padding: 10px; border-radius: var(--radius-md); border: 1px dashed var(--border-strong);
  background: var(--bg-elevated); color: var(--text-secondary); font-size: 12px; cursor: pointer;
}
.import-dropzone:hover, .import-dropzone.active {
  border-color: var(--accent); color: var(--accent); background: var(--accent-soft);
}
</style>
