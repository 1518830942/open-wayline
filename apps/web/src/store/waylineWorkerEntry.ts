/**
 * Dedicated Vite ES Web Worker entrypoint forwarding to `@open-wayline/worker/worker`.
 * Ensures Vite bundles the worker cleanly in both `vite dev` and `vite build`.
 */
import '@open-wayline/worker/worker';
