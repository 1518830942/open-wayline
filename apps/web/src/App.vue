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
  cancelActiveGizmoDrag, deleteSelectedWaypoint, exitFpvIfActive, flushPendingAutoSave,
  initStudio, interactionTool, kmzModalOpen, leftDrawerOpen, redoMission,
  rightDrawerOpen, setTool, stopSimulation, syncDrawersToViewport, undoMission, workerClient,
} from './store/studioStore';
import { destroySdkBridge, initSdkBridge } from './bridge/sdkBridge';

const NATIVE_UNDO_INPUTS = new Set(['text', 'url', 'search', 'email']);

const closeMobileDrawers = () => { leftDrawerOpen.value = rightDrawerOpen.value = false; };
const handlePageHide = () => { void flushPendingAutoSave(); };

function isFormControl(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable);
}

function usesNativeTextUndo(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.tagName === 'TEXTAREA' || target.isContentEditable) return true;
  return target.tagName === 'INPUT' && NATIVE_UNDO_INPUTS.has(((target as HTMLInputElement).type || 'text').toLowerCase());
}

function handleEscape(): boolean {
  if (cancelActiveGizmoDrag(true)) return true;
  if (kmzModalOpen.value) { kmzModalOpen.value = false; return true; }
  if (interactionTool.value !== 'select') { setTool('select'); return true; }
  return exitFpvIfActive();
}

function handleGlobalKeyDown(ev: KeyboardEvent): void {
  if (ev.key === 'Escape') { if (handleEscape()) ev.preventDefault(); return; }
  if (kmzModalOpen.value) return;
  const key = ev.key.toLowerCase();
  if ((ev.metaKey || ev.ctrlKey) && (key === 'z' || key === 'y')) {
    if (usesNativeTextUndo(ev.target)) return;
    ev.preventDefault();
    if (key === 'y' || ev.shiftKey) redoMission();
    else undoMission();
    return;
  }
  if (!isFormControl(ev.target) && (ev.key === 'Delete' || ev.key === 'Backspace') && deleteSelectedWaypoint()) {
    ev.preventDefault();
  }
}

onMounted(async () => {
  window.addEventListener('resize', syncDrawersToViewport);
  window.addEventListener('keydown', handleGlobalKeyDown);
  window.addEventListener('pagehide', handlePageHide);
  syncDrawersToViewport();
  initSdkBridge();
  await initStudio();
});

onUnmounted(() => {
  stopSimulation();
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
      <div class="drawer-backdrop" :class="{ visible: leftDrawerOpen || rightDrawerOpen }" @click="closeMobileDrawers" />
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
