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
  deleteSelectedWaypoint,
  exitFpvIfActive,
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
import { destroySdkBridge, initSdkBridge } from './bridge/sdkBridge';

function closeMobileDrawers(): void {
  leftDrawerOpen.value = false;
  rightDrawerOpen.value = false;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable
  );
}

function handleGlobalKeyDown(ev: KeyboardEvent): void {
  // Escape always works to close modal, cancel active draw/pick tool, or exit FPV
  if (ev.key === 'Escape') {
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

  // Never intercept typing shortcuts inside text inputs/selects
  if (isEditableElement(ev.target)) {
    return;
  }

  const mod = ev.metaKey || ev.ctrlKey;
  if (mod && ev.key.toLowerCase() === 'z') {
    ev.preventDefault();
    if (ev.shiftKey) {
      redoMission();
    } else {
      undoMission();
    }
    return;
  }

  if (mod && ev.key.toLowerCase() === 'y') {
    ev.preventDefault();
    redoMission();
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
  syncDrawersToViewport();
  initSdkBridge();
  await initStudio();
});

onUnmounted(() => {
  window.removeEventListener('resize', syncDrawersToViewport);
  window.removeEventListener('keydown', handleGlobalKeyDown);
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
