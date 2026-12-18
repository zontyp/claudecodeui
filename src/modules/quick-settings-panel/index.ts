export { default as QuickSettingsPanel } from '@/modules/quick-settings-panel/QuickSettingsPanelView';

import { QUICK_SETTINGS_TOGGLE_EVENT } from '@/modules/quick-settings-panel/QuickSettingsPanelView';

/** 🧭 PekChat: opens/closes the quick settings drawer — used by the sidebar's "Quick settings" row. */
export function toggleQuickSettings(): void {
  window.dispatchEvent(new Event(QUICK_SETTINGS_TOGGLE_EVENT));
}
