import { prefs } from "./prefs.svelte";
import { createSettingSlider } from "./settingSlider.svelte";

export const backgroundIntensity = createSettingSlider(
  "background-intensity-preview", { min: 0, max: 100 },
  (value) => prefs.set("oxbow.background.intensity", value), () => prefs.reload(),
);
export const { input: previewIntensity, discard: discardIntensity, save: saveIntensity } = backgroundIntensity;
