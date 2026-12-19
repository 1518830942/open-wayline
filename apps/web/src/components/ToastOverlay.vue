<script setup lang="ts">
import { toasts } from '../store/studioStore';
import AppIcon from './AppIcon.vue';
</script>

<template>
  <div class="toast-stack" aria-live="polite">
    <div v-for="item in toasts" :key="item.id" class="toast-item" :class="`kind-${item.kind}`">
      <AppIcon :name="item.kind === 'error' || item.kind === 'warning' ? 'alert' : 'check'" :size="14" />
      <span>{{ item.text }}</span>
    </div>
  </div>
</template>

<style scoped>
.toast-stack {
  position: fixed;
  top: calc(var(--header-h) + 58px);
  left: 12px;
  right: 12px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  z-index: 70;
  pointer-events: none;
}
.toast-item {
  display: flex;
  align-items: center;
  gap: 7px;
  max-width: min(560px, 100%);
  padding: 7px 12px;
  border-radius: var(--radius-md);
  background: var(--bg-hud-solid);
  border: 1px solid var(--toast-c, var(--border-strong));
  box-shadow: var(--shadow-md);
  font-size: 12px;
  font-weight: 500;
  color: var(--toast-c, var(--text-primary));
}
.toast-item :deep(svg) { flex-shrink: 0; }
.toast-item > span { min-width: 0; overflow-wrap: anywhere; word-break: break-word; line-height: 1.35; }
.kind-success { --toast-c: var(--success); }
.kind-warning { --toast-c: var(--warning); }
.kind-error { --toast-c: var(--danger); }
</style>
