import { prefs } from "./prefs.svelte";
import { createSettingSlider } from "./settingSlider.svelte";

const key = "oxbow.background.intensity";
export const backgroundIntensity = createSettingSlider(
  "background-intensity-preview", { min: 0, max: 100 },
  (value) => prefs.setSlider(key, value), (revision) => prefs.reloadSlider(key, revision),
);
export const { input: previewIntensity, discard: discardIntensity, save: saveIntensity } = backgroundIntensity;
