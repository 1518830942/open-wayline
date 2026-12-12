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
  initStudio,
  leftDrawerOpen,
  rightDrawerOpen,
  syncDrawersToViewport,
  workerClient,
} from './store/studioStore';
import { destroySdkBridge, initSdkBridge } from './bridge/sdkBridge';

function closeMobileDrawers(): void {
  leftDrawerOpen.value = false;
  rightDrawerOpen.value = false;
}

onMounted(async () => {
  window.addEventListener('resize', syncDrawersToViewport);
  syncDrawersToViewport();
  initSdkBridge();
  await initStudio();
});

onUnmounted(() => {
  window.removeEventListener('resize', syncDrawersToViewport);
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
