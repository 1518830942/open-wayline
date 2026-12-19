<script lang="ts">
import type { IconName } from './AppIcon.vue';

export interface NumberField {
  kind: 'number'; id: string; label: string; value: number | ''; min: number; max: number;
  step?: number | 'any'; required?: boolean; testId?: string;
  onInput: (ev: Event) => void; onChange?: (ev: Event) => void; onBlur?: (ev: Event) => void;
}
export interface RangeField {
  kind: 'range'; id: string; label: string; value: number; displayValue: string; min: number; max: number;
  step?: number | 'any'; testId?: string; readoutTestId?: string;
  onInput: (val: number) => void; onChange?: () => void;
}
export interface SelectField {
  kind: 'select'; id: string; label: string; value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  testId?: string; onChange: (val: string) => void;
}
export interface ToggleField {
  kind: 'toggle'; id: string; label: string; checked: boolean; testId?: string; onToggle: () => void;
}
export interface PairField {
  kind: 'pair'; id: string; left: NumberField | SelectField; right: NumberField | SelectField;
}
export interface ActionsField {
  kind: 'actions'; id: string;
  buttons: ReadonlyArray<{ label: string; icon?: IconName; active?: boolean; testId?: string; onClick: () => void }>;
}
export type FieldDescriptor =
  | NumberField | RangeField | SelectField | ToggleField | PairField | ActionsField
  | { kind: 'divider'; id: string }
  | { kind: 'hint'; id: string; text: string; testId?: string };
</script>

<script setup lang="ts">
import AppIcon from './AppIcon.vue';
defineOptions({ name: 'FieldRow' });
defineProps<{ field: FieldDescriptor }>();

function syncNumberFallback(field: NumberField, ev: Event): void {
  const el = ev.target as HTMLInputElement | null;
  if (!el) return;
  const display = field.value === '' ? '' : Number.isFinite(field.value) ? String(field.value) : '';
  if (el.value !== display || el.validity.badInput) el.value = display;
}

function onNumberChange(field: NumberField, ev: Event): void {
  field.onChange?.(ev);
  if (!field.onBlur) syncNumberFallback(field, ev);
}

function onNumberBlur(field: NumberField, ev: Event): void {
  if (field.onBlur) field.onBlur(ev);
  else syncNumberFallback(field, ev);
}
</script>

<template>
  <div v-if="field.kind === 'pair'" class="field-row">
    <FieldRow :field="field.left" />
    <FieldRow :field="field.right" />
  </div>

  <div v-else-if="field.kind === 'actions'" class="btn-row" style="margin-bottom: 10px">
    <button
      v-for="(btn, idx) in field.buttons"
      :key="idx"
      type="button"
      class="btn btn-sm"
      :class="btn.active ? 'btn-primary' : ''"
      :data-testid="btn.testId"
      @click="btn.onClick"
    >
      <AppIcon v-if="btn.icon" :name="btn.icon" :size="12" />{{ btn.label }}
    </button>
  </div>

  <div v-else-if="field.kind === 'range'" class="field-group">
    <div class="field-label">
      <span>{{ field.label }}</span>
      <span class="mono" :data-testid="field.readoutTestId">{{ field.displayValue }}</span>
    </div>
    <input
      class="range-input" type="range"
      :min="field.min" :max="field.max" :step="field.step ?? 1"
      :data-testid="field.testId" :value="field.value"
      @input="field.onInput(Number(($event.target as HTMLInputElement).value))"
      @change="field.onChange?.()"
    />
  </div>

  <div v-else-if="field.kind === 'number'" class="field-group">
    <label class="field-label">{{ field.label }}</label>
    <input
      class="input mono" type="number"
      :min="field.min" :max="field.max" :step="field.step ?? 'any'"
      :required="field.required || undefined" :data-testid="field.testId" :value="field.value"
      @input="field.onInput($event)" @change="onNumberChange(field, $event)" @blur="onNumberBlur(field, $event)"
    />
  </div>

  <div v-else-if="field.kind === 'select'" class="field-group">
    <label class="field-label">{{ field.label }}</label>
    <select class="select" :data-testid="field.testId" :value="field.value" @change="field.onChange(($event.target as HTMLSelectElement).value)">
      <option v-for="opt in field.options" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
    </select>
  </div>

  <div v-else-if="field.kind === 'toggle'" class="toggle-row">
    <span>{{ field.label }}</span>
    <button type="button" class="switch" role="switch" :aria-checked="field.checked" :data-testid="field.testId" @click="field.onToggle" />
  </div>

  <div v-else-if="field.kind === 'divider'" class="divider" />
  <p v-else-if="field.kind === 'hint'" class="param-hint" :data-testid="field.testId">{{ field.text }}</p>
</template>
