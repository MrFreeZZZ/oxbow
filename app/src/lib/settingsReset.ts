import { confirm, type Recovery, type Request } from "./confirm.svelte";
import { prefs, type GroupResetKeys } from "./prefs.svelte";

export function patternConflict(output: string, draft?: () => Request): Recovery | null {
  if (!output.startsWith("Secret patterns changed.") && !output.startsWith("settings.json changed on disk.")) return null;
  return {
    title: "Secret patterns changed in another window",
    body: [draft
      ? "Your changes weren’t saved. Reload the latest list, then review and add your pattern again."
      : "Your changes weren’t saved. Reload the latest list and review it before trying again."],
    icon: "key", tone: "warn", close: "Cancel",
    note: draft ? "Your draft will be kept." : undefined,
    act: {
      label: "Reload Patterns",
      run: async () => {
        await prefs.reload();
        if (prefs.unreadable) throw prefs.unreadable;
        if (!draft) return "Patterns reloaded.";
        confirm.say("Patterns reloaded. Review the list before adding your draft.", "info", {
          label: "Review Draft…", run: () => void confirm.run(draft()),
        });
      },
    },
  };
}

export function confirmSettingReset(keys: GroupResetKeys, label: string, warning: string, beforeReset?: () => void) {
  if (confirm.request) return;
  const expected = keys.length === 1 && keys[0] === "oxbow.secrets.patterns" ? prefs.patternSnapshot() : null;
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
        if (expected) await prefs.savePatterns(expected, []);
        else await prefs.saveGroupReset(keys);
        return `${label} reset to defaults.`;
      },
    },
    recover: (failure) => (expected && patternConflict(failure.output)) ?? ({
      title: `Couldn’t reset ${label}`,
      body: [failure.output],
      icon: "reset",
      tone: "err",
      alt: { label: "Try Again…", request: () => request },
    }),
  };
  return confirm.run(request);
}
