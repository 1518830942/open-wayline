<script setup lang="ts">
import { toasts } from '../store/studioStore';
import AppIcon from './AppIcon.vue';
</script>

<template>
  <div class="toast-stack" aria-live="polite">
    <div v-for="item in toasts" :key="item.id" class="toast-item" :class="`kind-${item.kind}`">
      <AppIcon
        :name="item.kind === 'error' || item.kind === 'warning' ? 'alert' : 'check'"
        :size="14"
      />
      <span>{{ item.text }}</span>
    </div>
  </div>
</template>

<style scoped>
.toast-stack {
  position: fixed;
  top: calc(var(--header-h) + 58px);
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  flex-direction: column;
  gap: 6px;
  z-index: 70;
  pointer-events: none;
  max-width: calc(100vw - 24px);
}

.toast-item {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 7px 12px;
  border-radius: var(--radius-md);
  background: var(--bg-hud-solid);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-md);
  font-size: 12px;
  font-weight: 500;
  color: var(--text-primary);
}

.toast-item.kind-success {
  border-color: var(--success);
  color: var(--success);
}

.toast-item.kind-warning {
  border-color: var(--warning);
  color: var(--warning);
}

.toast-item.kind-error {
  border-color: var(--danger);
  color: var(--danger);
}
</style>
