<script setup lang="ts">
export type IconName =
  | 'route'
  | 'grid'
  | 'cube'
  | 'corridor'
  | 'facade'
  | 'orbit'
  | 'inspect'
  | 'radar'
  | 'drone'
  | 'building'
  | 'layers'
  | 'shield'
  | 'map'
  | 'download'
  | 'upload'
  | 'code'
  | 'sun'
  | 'moon'
  | 'globe'
  | 'compass'
  | 'home'
  | 'axis'
  | 'camera'
  | 'eye'
  | 'eyeOff'
  | 'play'
  | 'pause'
  | 'stop'
  | 'plus'
  | 'trash'
  | 'chevronDown'
  | 'chevronUp'
  | 'panelLeft'
  | 'panelRight'
  | 'check'
  | 'alert'
  | 'x'
  | 'copy'
  | 'server'
  | 'mountain'
  | 'target'
  | 'sparkles';

withDefaults(
  defineProps<{
    name: IconName;
    size?: number;
  }>(),
  { size: 15 },
);
</script>

<template>
  <svg
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.9"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <template v-if="name === 'route'">
      <circle cx="5" cy="18" r="2.5" />
      <circle cx="12" cy="7" r="2.5" />
      <circle cx="19" cy="14" r="2.5" />
      <path d="M6.8 16L10.3 9.2M13.8 8.8L17.2 12.2" />
    </template>
    <template v-else-if="name === 'grid'">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M3 9h18M3 15h18M9 4v16M15 4v16" />
    </template>
    <template v-else-if="name === 'cube'">
      <path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3z" />
      <path d="M12 12l8-4.5M12 12v9M12 12L4 7.5" />
    </template>
    <template v-else-if="name === 'corridor'">
      <path d="M4 17l5-10 6 4 5-7" />
      <path d="M4 21l5-10 6 4 5-7" stroke-dasharray="3 2" opacity="0.65" />
    </template>
    <template v-else-if="name === 'facade'">
      <rect x="4" y="4" width="10" height="16" rx="1" />
      <path d="M7 8h4M7 12h4M7 16h4M18 6v12M18 6l2 2M18 18l2-2" />
    </template>
    <template v-else-if="name === 'orbit'">
      <ellipse cx="12" cy="12" rx="9" ry="4" />
      <ellipse cx="12" cy="12" rx="9" ry="4" transform="rotate(60 12 12)" />
      <circle cx="12" cy="12" r="2.2" fill="currentColor" />
    </template>
    <template v-else-if="name === 'inspect'">
      <path d="M4 19V7l8-4 8 4v12" />
      <circle cx="12" cy="13" r="3" />
      <path d="M12 7v2M12 17v2M7 13h2M15 13h2" />
    </template>
    <template v-else-if="name === 'radar'">
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="5" />
      <path d="M12 12l6-4" />
      <circle cx="12" cy="12" r="1.5" fill="currentColor" />
    </template>
    <template v-else-if="name === 'drone'">
      <circle cx="5.5" cy="5.5" r="2.5" />
      <circle cx="18.5" cy="5.5" r="2.5" />
      <circle cx="5.5" cy="18.5" r="2.5" />
      <circle cx="18.5" cy="18.5" r="2.5" />
      <path d="M7.5 7.5L16.5 16.5M16.5 7.5L7.5 16.5" />
      <rect x="9.5" y="9.5" width="5" height="5" rx="1.2" fill="currentColor" />
    </template>
    <template v-else-if="name === 'building'">
      <path d="M4 20h16M6 20V5l6-2v17M12 9h6v11" />
      <path d="M8.5 8h1M8.5 12h1M8.5 16h1M14.5 12h1M14.5 16h1" />
    </template>
    <template v-else-if="name === 'layers'">
      <path d="M12 3l9 5-9 5-9-5 9-5z" />
      <path d="M3 13l9 5 9-5M3 17l9 5 9-5" />
    </template>
    <template v-else-if="name === 'shield'">
      <path d="M12 3l7 3v6c0 4.6-3 7.8-7 9-4-1.2-7-4.4-7-9V6l7-3z" />
      <path d="M9.5 12l2 2 3.5-4" />
    </template>
    <template v-else-if="name === 'map'">
      <path d="M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2V6zM9 4v14M15 6v14" />
    </template>
    <template v-else-if="name === 'download'">
      <path d="M12 4v11m0 0l-4-4m4 4l4-4M4 19h16" />
    </template>
    <template v-else-if="name === 'upload'">
      <path d="M12 15V4m0 0L8 8m4-4l4 4M4 19h16" />
    </template>
    <template v-else-if="name === 'code'">
      <path d="M8 7l-5 5 5 5M16 7l5 5-5 5M13.5 5l-3 14" />
    </template>
    <template v-else-if="name === 'sun'">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </template>
    <template v-else-if="name === 'moon'">
      <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />
    </template>
    <template v-else-if="name === 'globe'">
      <circle cx="12" cy="12" r="9" />
      <ellipse cx="12" cy="12" rx="4" ry="9" />
      <path d="M3 12h18" />
    </template>
    <template v-else-if="name === 'compass'">
      <circle cx="12" cy="12" r="9" />
      <polygon points="15.5 8.5 13.5 13.5 8.5 15.5 10.5 10.5" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'home'">
      <path d="M3 11l9-7 9 7M6 10v9h12v-9" />
    </template>
    <template v-else-if="name === 'axis'">
      <path d="M12 12V3m0 0l-2.5 2.5M12 3l2.5 2.5" />
      <path d="M12 12l8 4.5M12 12l-8 4.5" />
    </template>
    <template v-else-if="name === 'camera'">
      <path d="M4 8h3l2-2h6l2 2h3v10H4V8z" />
      <circle cx="12" cy="13" r="3" />
    </template>
    <template v-else-if="name === 'eye'">
      <path d="M2 12s3.8-6 10-6 10 6 10 6-3.8 6-10 6-10-6-10-6z" />
      <circle cx="12" cy="12" r="2.5" />
    </template>
    <template v-else-if="name === 'eyeOff'">
      <path d="M17.9 17.9A10.6 10.6 0 0 1 12 18c-6.2 0-10-6-10-6a18.4 18.4 0 0 1 5.1-4.9M9.9 6.2A9.8 9.8 0 0 1 12 6c6.2 0 10 6 10 6a18.5 18.5 0 0 1-2.2 3.2" />
      <path d="M3 3l18 18" />
    </template>
    <template v-else-if="name === 'play'">
      <polygon points="7 5 19 12 7 19" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'pause'">
      <rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none" />
      <rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'stop'">
      <rect x="6" y="6" width="12" height="12" rx="1.5" fill="currentColor" stroke="none" />
    </template>
    <template v-else-if="name === 'plus'">
      <path d="M12 5v14M5 12h14" />
    </template>
    <template v-else-if="name === 'trash'">
      <path d="M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13" />
    </template>
    <template v-else-if="name === 'chevronDown'">
      <path d="M6 9l6 6 6-6" />
    </template>
    <template v-else-if="name === 'chevronUp'">
      <path d="M6 15l6-6 6 6" />
    </template>
    <template v-else-if="name === 'panelLeft'">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M9 4v16" />
    </template>
    <template v-else-if="name === 'panelRight'">
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M15 4v16" />
    </template>
    <template v-else-if="name === 'check'">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </template>
    <template v-else-if="name === 'alert'">
      <path d="M12 3L2.5 19.5h19L12 3zM12 9.5v4.5M12 17h.01" />
    </template>
    <template v-else-if="name === 'x'">
      <path d="M6 6l12 12M18 6L6 18" />
    </template>
    <template v-else-if="name === 'copy'">
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </template>
    <template v-else-if="name === 'server'">
      <rect x="3" y="4" width="18" height="6" rx="1.5" />
      <rect x="3" y="14" width="18" height="6" rx="1.5" />
      <circle cx="7" cy="7" r="1" fill="currentColor" />
      <circle cx="7" cy="17" r="1" fill="currentColor" />
    </template>
    <template v-else-if="name === 'mountain'">
      <path d="M3 19l6-11 4 6 3-4 5 9H3z" />
    </template>
    <template v-else-if="name === 'target'">
      <circle cx="12" cy="12" r="8" />
      <circle cx="12" cy="12" r="3" />
      <path d="M12 2v3M12 19v3M2 12h3M19 12h3" />
    </template>
    <template v-else-if="name === 'sparkles'">
      <path d="M12 3l1.8 4.8L19 9.5l-4.5 2.4L13 17l-2.4-4.5L6 10.5l4.5-2.2L12 3z" />
    </template>
  </svg>
</template>
