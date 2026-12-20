import { settingsRoute } from "./lib/settingsNavigation";
import { mount } from "svelte";
import { installTooltips } from "./lib/tooltip";
import "./app.css";
import WordPopover from "./lib/WordPopover.svelte";
import UpdateRestartGate from "./lib/UpdateRestartGate.svelte";
import WindowBackground from "./lib/WindowBackground.svelte";
import { applyFileListVariables } from "./lib/fileListSettings";
import { followFileListMode } from "./lib/listView.svelte";
import { followDisplay, followLook } from "./lib/prefs.svelte";

installTooltips();
const route = location.hash;
const settings = settingsRoute(route) !== null;
const auxiliary = settings || ["#about", "#console", "#command", "#commit-summary"].includes(route);
// Fetch the repository window's scripts and styles while applying the saved appearance.
const repositoryWindow = auxiliary ? null : import("./RepoWindow.svelte");
followLook(settings || !auxiliary);
followDisplay();
if (!auxiliary || route === "#commit-summary") {
  applyFileListVariables();
  followFileListMode(auxiliary);
}
// Selected rows go grey while the window is in the background, as in macOS lists.
const windowState = () => (document.documentElement.dataset.window = document.hasFocus() ? "active" : "inactive");
addEventListener("focus", windowState);
addEventListener("blur", windowState);
windowState();

// Auxiliary windows use a hash route and load their views on demand.
const target = document.getElementById("app")!;
if (settings) void import("./lib/SettingsWindow.svelte").then((m) => mount(m.default, { target }));
else if (route === "#about") void import("./lib/AboutWindow.svelte").then((m) => mount(m.default, { target }));
else if (route === "#console") void import("./lib/ConsoleWindow.svelte").then((m) => mount(m.default, { target }));
else if (route === "#command") void import("./lib/UserCommandWindow.svelte").then((m) => mount(m.default, { target }));
else if (route === "#commit-summary") void import("./lib/CommitSummaryWindow.svelte").then((m) => mount(m.default, { target }));
else if (repositoryWindow) {
  mount(WindowBackground, { target: document.body });
  void repositoryWindow.then((m) => mount(m.default, { target }));
}
// What a word of a git command means, over every window's sheets.
if (auxiliary && route !== "#about") {
  mount(WordPopover, { target: document.body });
}

mount(UpdateRestartGate, { target: document.body });
