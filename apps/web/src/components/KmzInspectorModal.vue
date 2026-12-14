<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { locale, messages } from '../i18n';
import { localizeDjiComplianceIssue } from '../i18n/safetyI18n';
import {
  activeWaypoints,
  canExportKmz,
  djiCompliance,
  djiStrictMode,
  importKmzFile,
  kmzBytes,
  kmzModalOpen,
  setDjiStrictMode,
  templateKml,
  triggerUiKmzExport,
  waylinesWpml,
} from '../store/studioStore';
import AppIcon from './AppIcon.vue';

const MAX_HIGHLIGHT_LINES = 260;
const MAX_HIGHLIGHT_CHARS = 42_000;
const RAW_LINE_H = 18;
const DEFAULT_RAW_VIEWPORT_PX = 504;
const RAW_OVERSCAN_LINES = 16;
const MAX_VIRTUAL_SCROLL_PX = 10_000_000;

const activeTab = ref<'template' | 'waylines'>('template');
const showFullRaw = ref(false);
const copied = ref(false);
const fileInputRef = ref<HTMLInputElement | null>(null);
const rawViewerRef = ref<HTMLElement | null>(null);
const rawScrollTop = ref(0);
const rawViewportHeight = ref(DEFAULT_RAW_VIEWPORT_PX);
const dropActive = ref(false);
let rawResizeObserver: ResizeObserver | null = null;

function syncRawViewportHeight(): void {
  const el = rawViewerRef.value;
  if (el && el.clientHeight > 0) {
    rawViewportHeight.value = el.clientHeight;
  }
}

function disconnectRawObserver(): void {
  if (rawResizeObserver) {
    rawResizeObserver.disconnect();
    rawResizeObserver = null;
  }
}

onBeforeUnmount(() => {
  disconnectRawObserver();
});

watch([activeTab, kmzModalOpen], () => {
  showFullRaw.value = false;
  rawScrollTop.value = 0;
  disconnectRawObserver();
});

watch(showFullRaw, (showing) => {
  rawScrollTop.value = 0;
  disconnectRawObserver();
  if (rawViewerRef.value) {
    rawViewerRef.value.scrollTop = 0;
  }
  if (showing) {
    void nextTick(() => {
      syncRawViewportHeight();
      if (rawViewerRef.value && typeof ResizeObserver !== 'undefined') {
        rawResizeObserver = new ResizeObserver(() => {
          syncRawViewportHeight();
        });
        rawResizeObserver.observe(rawViewerRef.value);
      }
    });
  }
});

const activeXml = computed(() =>
  activeTab.value === 'template' ? templateKml.value : waylinesWpml.value,
);

const sizeKb = computed(() => {
  const bytes = kmzBytes.value?.byteLength ?? 0;
  return `${(bytes / 1024).toFixed(2)} KB`;
});

const complianceSummaryText = computed(() => {
  const rep = djiCompliance.value;
  if (!rep) return '';
  return messages.value.kmz.complianceChecks
    .replace('{passed}', String(rep.passedRules))
    .replace('{total}', String(rep.checkedRules))
    .replace('{score}', String(rep.score));
});

const localizedComplianceIssues = computed(() => {
  const issues = djiCompliance.value?.issues ?? [];
  return issues.map((issue, idx) => ({
    key: `${issue.ruleId}-${issue.waypointIndex ?? 'all'}-${idx}`,
    raw: issue,
    text: localizeDjiComplianceIssue(issue, locale.value),
  }));
});

/**
 * Counts newlines in a multi-MB string using V8's SIMD-accelerated `indexOf('\n')`
 * without allocating `275,000+` string objects via `raw.split('\n')`!
 */
function countLinesFast(raw: string, startFromOffset = 0, initialLines = 1): number {
  let count = initialLines;
  let idx = raw.indexOf('\n', startFromOffset);
  while (idx !== -1) {
    count += 1;
    idx = raw.indexOf('\n', idx + 1);
  }
  return count;
}

const previewMeta = computed(() => {
  if (!kmzModalOpen.value) {
    return {
      isTruncated: false,
      shownLines: 0,
      totalLines: 0,
      previewSlice: '',
    };
  }
  const raw = activeXml.value || messages.value.kmz.compilingPlaceholder;
  const rawLen = raw.length;

  // Scan ONLY the first MAX_HIGHLIGHT_LINES newlines via indexOf('\n')
  let linesFound = 1;
  let searchPos = 0;
  let cutOffset = -1;

  while (linesFound <= MAX_HIGHLIGHT_LINES) {
    const nl = raw.indexOf('\n', searchPos);
    if (nl === -1) {
      break;
    }
    if (linesFound === MAX_HIGHLIGHT_LINES) {
      cutOffset = nl;
      break;
    }
    linesFound += 1;
    searchPos = nl + 1;
    if (searchPos >= MAX_HIGHLIGHT_CHARS) {
      cutOffset = MAX_HIGHLIGHT_CHARS;
      break;
    }
  }

  const exceedsCharCap = rawLen > MAX_HIGHLIGHT_CHARS;
  if (cutOffset === -1 && !exceedsCharCap) {
    return {
      isTruncated: false,
      shownLines: linesFound,
      totalLines: linesFound,
      previewSlice: raw,
    };
  }

  const finalCut =
    cutOffset !== -1 ? Math.min(cutOffset, MAX_HIGHLIGHT_CHARS) : MAX_HIGHLIGHT_CHARS;
  const previewSlice = raw.slice(0, finalCut);
  const shownLines = countLinesFast(previewSlice, 0, 1);
  const totalLines =
    cutOffset !== -1 && finalCut === cutOffset
      ? countLinesFast(raw, cutOffset + 1, MAX_HIGHLIGHT_LINES + 1)
      : countLinesFast(raw, finalCut, shownLines);

  return {
    isTruncated: true,
    shownLines,
    totalLines,
    previewSlice,
  };
});

// Lazily built Int32Array newline offset index ONLY when user clicks "Show Full Raw"
let cachedRawRef = '';
let cachedLineStarts: Int32Array | null = null;

function getLineStarts(raw: string): Int32Array {
  if (raw === cachedRawRef && cachedLineStarts) {
    return cachedLineStarts;
  }
  const totalLines = countLinesFast(raw, 0, 1);
  const starts = new Int32Array(totalLines + 1);
  starts[0] = 0;
  let lineIdx = 1;
  let pos = raw.indexOf('\n', 0);
  while (pos !== -1) {
    starts[lineIdx++] = pos + 1;
    pos = raw.indexOf('\n', pos + 1);
  }
  starts[totalLines] = raw.length + 1;
  cachedRawRef = raw;
  cachedLineStarts = starts;
  return starts;
}

function onRawScroll(ev: Event): void {
  const el = ev.target as HTMLElement;
  rawScrollTop.value = el.scrollTop;
  if (el.clientHeight > 0 && el.clientHeight !== rawViewportHeight.value) {
    rawViewportHeight.value = el.clientHeight;
  }
}

const virtualRawWindow = computed(() => {
  if (!kmzModalOpen.value || !showFullRaw.value) {
    return { totalHeightPx: 0, offsetTopPx: 0, textChunk: '' };
  }
  const raw = activeXml.value;
  if (!raw) {
    return { totalHeightPx: 0, offsetTopPx: 0, textChunk: '' };
  }
  const starts = getLineStarts(raw);
  const totalLines = starts.length - 1;
  const naturalHeight = totalLines * RAW_LINE_H;
  const viewportH = Math.max(RAW_LINE_H, rawViewportHeight.value);
  const visibleLines = Math.ceil(viewportH / RAW_LINE_H) + 2;

  let totalHeightPx: number;
  let virtualTop: number;
  if (naturalHeight <= MAX_VIRTUAL_SCROLL_PX) {
    totalHeightPx = naturalHeight;
    virtualTop = Math.min(Math.max(0, rawScrollTop.value), Math.max(0, naturalHeight - viewportH));
  } else {
    totalHeightPx = MAX_VIRTUAL_SCROLL_PX;
    const maxScrollTop = Math.max(1, totalHeightPx - viewportH);
    const maxVirtualTop = Math.max(0, naturalHeight - viewportH);
    const ratio = Math.min(1, Math.max(0, rawScrollTop.value / maxScrollTop));
    virtualTop = ratio * maxVirtualTop;
  }

  const firstVisible = Math.floor(virtualTop / RAW_LINE_H);
  const startLine = Math.max(0, firstVisible - RAW_OVERSCAN_LINES);
  const endLine = Math.min(totalLines, firstVisible + visibleLines + RAW_OVERSCAN_LINES);

  const charStart = starts[startLine] ?? 0;
  const nextLineStart = starts[endLine] ?? raw.length + 1;
  const charEnd = Math.min(raw.length, Math.max(charStart, nextLineStart - 1));
  const offsetTopPx =
    naturalHeight <= MAX_VIRTUAL_SCROLL_PX
      ? startLine * RAW_LINE_H
      : Math.max(0, Math.round(rawScrollTop.value - (virtualTop - startLine * RAW_LINE_H)));

  return {
    totalHeightPx,
    offsetTopPx,
    textChunk: raw.slice(charStart, charEnd),
  };
});

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const highlightedPreview = computed(() => {
  if (!kmzModalOpen.value || showFullRaw.value) return '';
  const escaped = escapeHtml(previewMeta.value.previewSlice);
  return escaped.replace(
    /(&lt;\/?)([a-zA-Z0-9_:-]+)([^&]*?)(\/?&gt;)/g,
    (_m, open: string, tag: string, attrs: string, close: string) => {
      const styledAttrs = attrs.replace(
        /([a-zA-Z0-9_:-]+)=("[^"]*")/g,
        '<span class="xml-attr">$1</span>=<span class="xml-val">$2</span>',
      );
      return `<span class="xml-punct">${open}</span><span class="xml-tag">${tag}</span>${styledAttrs}<span class="xml-punct">${close}</span>`;
    },
  );
});

const truncationText = computed(() =>
  messages.value.kmz.truncatedNotice
    .replace('{shown}', String(previewMeta.value.shownLines))
    .replace('{total}', String(previewMeta.value.totalLines)),
);

async function copyXml(): Promise<void> {
  if (!activeXml.value) return;
  try {
    await navigator.clipboard.writeText(activeXml.value);
    copied.value = true;
    window.setTimeout(() => {
      copied.value = false;
    }, 1500);
  } catch {
    // ignore clipboard restrictions
  }
}

async function onFileSelected(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) {
    await importKmzFile(file);
  }
  input.value = '';
}

async function onDropKmz(ev: DragEvent): Promise<void> {
  dropActive.value = false;
  const file = ev.dataTransfer?.files?.[0];
  if (file) {
    await importKmzFile(file);
  }
}
</script>

<template>
  <div
    v-if="kmzModalOpen"
    class="modal-backdrop"
    data-testid="kmz-inspector-modal"
    @click.self="kmzModalOpen = false"
  >
    <div class="modal-card" role="dialog" aria-modal="true" :aria-label="messages.kmz.title">
      <header class="modal-header">
        <div>
          <h2 class="modal-title">{{ messages.kmz.title }}</h2>
          <p class="modal-sub">{{ messages.kmz.subtitle }}</p>
        </div>
        <button
          type="button"
          class="btn btn-ghost btn-icon"
          :title="messages.kmz.close"
          :aria-label="messages.kmz.close"
          data-testid="btn-close-kmz-modal"
          @click="kmzModalOpen = false"
        >
          <AppIcon name="x" :size="16" />
        </button>
      </header>

      <!-- Strict DJI Export Bar + Live Hardware Compliance Linter -->
      <div class="compliance-panel" data-testid="dji-compliance-panel">
        <div class="strict-row">
          <div class="strict-copy">
            <span class="strict-label">{{ messages.kmz.strictModeLabel }}</span>
            <span class="strict-hint">{{ messages.kmz.strictModeHint }}</span>
          </div>
          <button
            type="button"
            class="switch"
            role="switch"
            :aria-checked="djiStrictMode"
            :aria-label="messages.kmz.strictModeLabel"
            data-testid="toggle-dji-strict-mode"
            @click="setDjiStrictMode(!djiStrictMode)"
          />
        </div>

        <div v-if="djiCompliance" class="compliance-status-row">
          <div class="compliance-left">
            <span
              class="badge"
              :class="djiCompliance.compliant ? 'badge-pass' : 'badge-error'"
              data-testid="dji-compliance-badge"
            >
              <AppIcon :name="djiCompliance.compliant ? 'shield' : 'alert'" :size="12" />
              {{
                djiCompliance.compliant
                  ? messages.kmz.compliancePass
                  : messages.kmz.complianceFail
              }}
            </span>
            <span class="compliance-meta mono" data-testid="dji-compliance-score">
              {{ complianceSummaryText }}
            </span>
          </div>
          <span v-if="localizedComplianceIssues.length === 0" class="compliance-clean">
            {{ messages.kmz.complianceAllClean }}
          </span>
        </div>

        <div v-if="localizedComplianceIssues.length > 0" class="compliance-issues">
          <div
            v-for="item in localizedComplianceIssues"
            :key="item.key"
            class="compliance-issue-row"
            :class="`sev-${item.raw.severity}`"
            data-testid="dji-compliance-issue"
          >
            <span
              class="badge"
              :class="item.raw.severity === 'error' ? 'badge-error' : 'badge-warn'"
            >
              {{ item.text.ruleLabel }}
            </span>
            <span class="issue-loc mono">{{ item.text.locationLabel }}</span>
            <span class="issue-msg">{{ item.text.message }}</span>
          </div>
        </div>
      </div>

      <div class="modal-toolbar">
        <div class="file-tabs">
          <button
            type="button"
            class="file-tab mono"
            :class="{ active: activeTab === 'template' }"
            data-testid="kmz-tab-template"
            @click="activeTab = 'template'"
          >
            {{ messages.kmz.tabTemplate }}
          </button>
          <button
            type="button"
            class="file-tab mono"
            :class="{ active: activeTab === 'waylines' }"
            data-testid="kmz-tab-waylines"
            @click="activeTab = 'waylines'"
          >
            {{ messages.kmz.tabWaylines }}
          </button>
        </div>

        <div class="toolbar-actions">
          <span class="badge badge-info mono">{{ messages.kmz.sizeLabel }}: {{ sizeKb }}</span>
          <button
            type="button"
            class="btn btn-sm"
            :disabled="!activeXml"
            data-testid="btn-copy-xml"
            @click="copyXml"
          >
            <AppIcon :name="copied ? 'check' : 'copy'" :size="12" />
            {{ copied ? messages.kmz.copied : messages.kmz.copyXml }}
          </button>
          <button
            type="button"
            class="btn btn-sm btn-primary"
            :disabled="!canExportKmz"
            :title="
              activeWaypoints.length === 0
                ? messages.toast.kmzEmptyError
                : !canExportKmz
                  ? messages.toast.kmzInsufficientWaypointsError
                  : messages.kmz.exportBtn
            "
            data-testid="btn-modal-export-kmz"
            @click="triggerUiKmzExport"
          >
            <AppIcon name="download" :size="12" />
            {{ messages.kmz.exportBtn }}
          </button>
        </div>
      </div>

      <div v-if="previewMeta.isTruncated" class="truncation-bar" data-testid="kmz-truncation-bar">
        <span>{{ truncationText }}</span>
        <button
          type="button"
          class="btn btn-sm"
          data-testid="btn-toggle-full-xml"
          @click="showFullRaw = !showFullRaw"
        >
          {{ showFullRaw ? messages.kmz.showPreview : messages.kmz.showFullRaw }}
        </button>
      </div>

      <pre
        v-if="!showFullRaw"
        class="xml-viewer mono"
        data-testid="kmz-xml-content"
      ><code v-html="highlightedPreview" /></pre>
      <div
        v-else
        ref="rawViewerRef"
        class="xml-viewer xml-viewer-virtual mono"
        data-testid="kmz-xml-content"
        @scroll.passive="onRawScroll"
      >
        <div
          class="xml-virtual-sizer"
          :style="{
            height: `${virtualRawWindow.totalHeightPx}px`,
            paddingTop: `${virtualRawWindow.offsetTopPx}px`,
          }"
        >
          <pre class="xml-virtual-chunk mono">{{ virtualRawWindow.textChunk }}</pre>
        </div>
      </div>

      <div
        class="import-dropzone"
        :class="{ active: dropActive }"
        @dragover.prevent="dropActive = true"
        @dragleave.prevent="dropActive = false"
        @drop.prevent="onDropKmz"
        @click="fileInputRef?.click()"
      >
        <input
          ref="fileInputRef"
          type="file"
          accept=".kmz"
          class="sr-only"
          @change="onFileSelected"
        />
        <AppIcon name="upload" :size="15" />
        <span>{{ messages.kmz.importDrop }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: var(--bg-backdrop);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  z-index: 60;
}

.modal-card {
  width: min(940px, 100%);
  max-height: 90vh;
  display: flex;
  flex-direction: column;
  background: var(--bg-modal);
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  overflow: hidden;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--border-subtle);
}

.modal-title {
  margin: 0;
  font-size: 15px;
  font-weight: 700;
}

.modal-sub {
  margin: 2px 0 0 0;
  font-size: 11.5px;
  color: var(--text-secondary);
}

.compliance-panel {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
  background: var(--bg-surface);
  border-bottom: 1px solid var(--border-subtle);
}

.strict-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.strict-copy {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
}

.strict-label {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.strict-hint {
  font-size: 11px;
  color: var(--text-secondary);
}

.compliance-status-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.compliance-left {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.compliance-meta {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.compliance-clean {
  font-size: 11px;
  color: var(--success);
}

.compliance-issues {
  display: flex;
  flex-direction: column;
  gap: 5px;
  max-height: 96px;
  overflow-y: auto;
}

.compliance-issue-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 5px 8px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  font-size: 11.5px;
}

.compliance-issue-row.sev-error {
  border-color: rgba(239, 68, 68, 0.42);
}

.compliance-issue-row.sev-warning {
  border-color: rgba(245, 158, 11, 0.42);
}

.issue-loc {
  font-size: 10.5px;
  color: var(--text-muted);
}

.issue-msg {
  color: var(--text-secondary);
}

.modal-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 14px;
  background: var(--bg-elevated);
  border-bottom: 1px solid var(--border-subtle);
}

.truncation-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 14px;
  background: var(--accent-soft);
  border-bottom: 1px solid var(--border-accent);
  color: var(--text-primary);
  font-size: 11.5px;
}

.file-tabs,
.toolbar-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.file-tab {
  height: 28px;
  padding: 0 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-input);
  color: var(--text-secondary);
  font-size: 11.5px;
  font-weight: 600;
}

.file-tab.active {
  border-color: var(--border-accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.xml-viewer {
  flex: 1;
  min-height: 180px;
  max-height: 44vh;
  margin: 0;
  padding: 12px 14px;
  overflow: auto;
  background: var(--bg-input);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--text-primary);
}

.xml-viewer-virtual {
  padding: 8px 14px;
}

.xml-virtual-sizer {
  box-sizing: border-box;
}

.xml-virtual-chunk {
  margin: 0;
  font-size: 11.5px;
  line-height: 18px;
  white-space: pre;
}

.xml-viewer :deep(.xml-tag) {
  color: var(--accent);
}

.xml-viewer :deep(.xml-attr) {
  color: var(--warning);
}

.xml-viewer :deep(.xml-val) {
  color: var(--success);
}

.xml-viewer :deep(.xml-punct) {
  color: var(--text-muted);
}

.import-dropzone {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin: 10px 14px 12px;
  padding: 10px;
  border-radius: var(--radius-md);
  border: 1px dashed var(--border-strong);
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.import-dropzone:hover,
.import-dropzone.active {
  border-color: var(--accent);
  color: var(--accent);
  background: var(--accent-soft);
}

.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
}
</style>
