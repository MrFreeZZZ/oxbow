import { diffAppearance } from "./diffAppearance";
import { effectiveCodeTheme, effectiveLook, textContrast, windowPhoto } from "./prefs.svelte";

const rendered = $derived(diffAppearance(
  effectiveCodeTheme(), effectiveLook(), textContrast(), windowPhoto.hidden ? 0 : windowPhoto.opacity,
));

export const diffColors = () => rendered;
