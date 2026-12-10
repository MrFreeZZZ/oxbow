import { confirm, type Request } from "./confirm.svelte";
import { prefs, type GroupResetKeys } from "./prefs.svelte";

export function confirmSettingReset(keys: GroupResetKeys, label: string, warning: string, beforeReset?: () => void) {
  if (confirm.request) return;
  const request: Request = {
    title: `Reset ${label}?`,
    body: [warning],
    icon: "reset",
    button: "Reset",
    always: true,
    danger: true,
    status: `Resetting ${label}…`,
    local: {
      commands: [],
      run: async () => {
        beforeReset?.();
        await prefs.saveGroupReset(keys);
        return `${label} reset to defaults.`;
      },
    },
    recover: (failure) => ({
      title: `Couldn’t reset ${label}`,
      body: [failure.output],
      icon: "reset",
      tone: "err",
      alt: { label: "Try Again…", request: () => request },
    }),
  };
  return confirm.run(request);
}
