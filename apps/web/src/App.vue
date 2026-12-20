<script setup lang="ts">
import { onMounted, onUnmounted } from 'vue';
import TopHeader from './components/TopHeader.vue';
import LeftSidebar from './components/LeftSidebar.vue';
import RightInspector from './components/RightInspector.vue';
import CesiumViewport from './components/CesiumViewport.vue';
import BottomDrawer from './components/BottomDrawer.vue';
import KmzInspectorModal from './components/KmzInspectorModal.vue';
import ToastOverlay from './components/ToastOverlay.vue';
import {
  cancelActiveGizmoDrag,
  deleteSelectedWaypoint,
  exitFpvIfActive,
  flushPendingAutoSave,
  initStudio,
  interactionTool,
  kmzModalOpen,
  leftDrawerOpen,
  redoMission,
  rightDrawerOpen,
  setTool,
  syncDrawersToViewport,
  undoMission,
  workerClient,
} from './store/studioStore';
import { destroySdkBridge, emitSdkBridgeReady, initSdkBridge } from './bridge/sdkBridge';

function closeMobileDrawers(): void {
  leftDrawerOpen.value = false;
  rightDrawerOpen.value = false;
}

function isFormControlElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

/**
 * Only free-text inputs (`text`, `url`, `search`, `textarea`, `contenteditable`)
 * use native browser text Undo; range sliders, number inputs, selects, and switches
 * route `Cmd/Ctrl+Z` directly to `undoMission()` / `redoMission()`.
 */
function usesNativeTextUndo(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.tagName === 'TEXTAREA' || target.isContentEditable) return true;
  if (target.tagName === 'INPUT') {
    const type = ((target as HTMLInputElement).type || 'text').toLowerCase();
    return type === 'text' || type === 'url' || type === 'search' || type === 'email';
  }
  return false;
}

function handlePageHide(): void {
  void flushPendingAutoSave();
}

function handleGlobalKeyDown(ev: KeyboardEvent): void {
  // Never hijack keys while Chinese/CJK IME composition is active
  if (ev.isComposing || ev.keyCode === 229) {
    return;
  }

  // Escape always works to cancel active 3D ENU gizmo drag, close modal, cancel draw/pick tool, or exit FPV
  if (ev.key === 'Escape') {
    if (cancelActiveGizmoDrag(true)) {
      ev.preventDefault();
      return;
    }
    if (kmzModalOpen.value) {
      kmzModalOpen.value = false;
      ev.preventDefault();
      return;
    }
    if (interactionTool.value !== 'select') {
      setTool('select');
      ev.preventDefault();
      return;
    }
    if (exitFpvIfActive()) {
      ev.preventDefault();
      return;
    }
    return;
  }

  const mod = ev.metaKey || ev.ctrlKey;
  if (mod && ev.key.toLowerCase() === 'z') {
    if (usesNativeTextUndo(ev.target)) return;
    ev.preventDefault();
    if (ev.shiftKey) {
      redoMission();
    } else {
      undoMission();
    }
    return;
  }

  if (mod && ev.key.toLowerCase() === 'y') {
    if (usesNativeTextUndo(ev.target)) return;
    ev.preventDefault();
    redoMission();
    return;
  }

  // Never intercept Delete/Backspace inside any form control (including number inputs)
  if (isFormControlElement(ev.target)) {
    return;
  }

  if ((ev.key === 'Delete' || ev.key === 'Backspace') && !kmzModalOpen.value) {
    if (deleteSelectedWaypoint()) {
      ev.preventDefault();
    }
  }
}

onMounted(async () => {
  window.addEventListener('resize', syncDrawersToViewport);
  window.addEventListener('keydown', handleGlobalKeyDown);
  window.addEventListener('pagehide', handlePageHide);
  syncDrawersToViewport();
  initSdkBridge({ deferReady: true });
  await initStudio();
  emitSdkBridgeReady();
});

onUnmounted(() => {
  void flushPendingAutoSave();
  window.removeEventListener('resize', syncDrawersToViewport);
  window.removeEventListener('keydown', handleGlobalKeyDown);
  window.removeEventListener('pagehide', handlePageHide);
  destroySdkBridge();
  workerClient.dispose();
});
</script>

<template>
  <div class="studio-shell">
    <TopHeader />

    <div class="studio-body">
      <div
        class="drawer-backdrop"
        :class="{ visible: leftDrawerOpen || rightDrawerOpen }"
        @click="closeMobileDrawers"
      />

      <LeftSidebar />

      <main class="studio-center">
        <CesiumViewport />
        <BottomDrawer />
      </main>

      <RightInspector />
    </div>

    <KmzInspectorModal />
    <ToastOverlay />
  </div>
</template>
