export async function exerciseRepositoryProjects(page, paths) {
  const invoke = (command, payload) => window.__TAURI_INTERNALS__.invoke(command, payload);
  const active = () => document.querySelector(".repo-tab-view.active");
  const tab = (path) => [...active().querySelectorAll("[data-tab-id]")].find(button => button.dataset.tabPath === path);
  const label = () => active().querySelector("[data-project-button]");
  const members = () => active().querySelectorAll(".item[data-strip-project]");
  const add = () => active().querySelector('[aria-label="Open recent repository"]');
  const menuItem = (text) => page.until(() => [...active().querySelectorAll('[role="menuitem"]')]
    .find(button => button.textContent.trim() === text), text);
  const context = (button) => button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  const selected = (path) => tab(path)?.getAttribute("aria-current") === "true";
  const check = (value, message) => { if (!value) throw new Error(message); };
  const drag = async (source, destination, ready, after = false) => {
    const start = source.getBoundingClientRect();
    const x = start.left + start.width / 2;
    const y = start.top + start.height / 2;
    const pointer = (target, type, clientX, buttons) => target.dispatchEvent(new PointerEvent(type, {
      pointerId: 1, pointerType: "mouse", button: 0, buttons, clientX, clientY: y, bubbles: true, cancelable: true,
    }));
    pointer(source, "pointerdown", x, 1);
    if (ready) await page.until(ready, "dragged repository selected");
    pointer(window, "pointermove", x - 12, 1);
    await page.paint();
    const target = destination().getBoundingClientRect();
    const to = after ? target.right - 8 : target.left + Math.min(8, target.width / 2);
    pointer(window, "pointermove", to, 1);
    await page.paint();
    pointer(window, "pointerup", to, 0);
  };
  const size = (width) => invoke("plugin:window|set_size", { label: "main", value: { Logical: { width, height: 820 } } });

  await size(1360);
  await page.until(() => selected(paths.a), "standalone repository");
  for (const path of [paths.b, paths.c]) {
    await page.click("Open recent repository");
    const option = await page.until(() => page.all('[aria-label="Open a recent repository"] [role=option]')
      .find(item => item.querySelector(".detail")?.textContent === path), path);
    option.click();
    await page.until(() => selected(path), "selected repository");
  }
  context(tab(paths.b));
  (await menuItem("Add Tab to Project")).click();
  (await menuItem("New Project")).click();
  const name = await page.until(() => active().querySelector('input[aria-label="Project name"]'), "project editor");
  name.value = "Payments";
  name.dispatchEvent(new Event("change", { bubbles: true }));
  const blue = active().querySelector('[aria-label="Blue"][role="menuitemradio"]');
  blue.click();
  name.focus();
  name.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await page.until(() => label()?.querySelector(".project-name")?.textContent === "Payments", "renamed project");
  check(document.activeElement === label(), "Keyboard renaming did not return focus to the project");
  context(tab(paths.c));
  (await menuItem("Add Tab to Project")).click();
  (await menuItem("Payments")).click();
  await page.until(() => members().length === 2, "two grouped repositories");
  const [catalogProject] = await invoke("list_repo_projects");
  check(catalogProject?.name === "Payments" && catalogProject.color === "blue" &&
    catalogProject.paths.join("\n") === [paths.b, paths.c].join("\n"), "The catalog does not match the open project");
  const strip = active().querySelector('[data-repo-tab-list][role="toolbar"]');
  // Let the WebView serialize color-mix and gradients in its own color space.
  const background = value => {
    const probe = document.createElement("span");
    probe.style.background = value;
    active().append(probe);
    const style = getComputedStyle(probe);
    const result = value.startsWith("linear-gradient") ? style.backgroundImage : style.backgroundColor;
    probe.remove();
    return result;
  };
  const checkGlow = (end, color = "#007bed") => {
    const glow = getComputedStyle(label().parentElement, "::before");
    const width = end.getBoundingClientRect().right - label().getBoundingClientRect().left;
    check(Math.abs(parseFloat(glow.width) - width) <= 1 && glow.height === "34px" && glow.borderRadius === "10px",
      "Project capsule has the wrong bounds");
    const track = getComputedStyle(active().querySelector(".strip")).backgroundColor;
    const dark = document.documentElement.dataset.theme === "dark";
    const moreContrast = document.documentElement.dataset.contrast === "more";
    const activeProject = label().parentElement.classList.contains("active-project");
    const fill = activeProject
      ? (moreContrast ? 24 : dark ? 20 : 18)
      : (moreContrast ? 16 : dark ? 11 : 10);
    check(glow.backgroundColor === background(`color-mix(in srgb, ${color} ${fill}%, ${track})`) &&
      glow.boxShadow !== "none", "The capsule must tint evenly from the project color with an outline");
  };
  const close = path => getComputedStyle(tab(path).nextElementSibling);
  const settled = () => page.until(() => !active().querySelector(".strip").getAnimations({ subtree: true })
    .some(animation => animation.pending || animation.playState === "running"), "repository tab transitions finished");
  await settled();
  check(close(paths.b).width === "18px" && close(paths.c).opacity === "1", "Unexpected tab close controls");
  if (!tab(paths.b).parentElement.matches(":hover, :focus-within")) {
    check(close(paths.b).opacity === "0" && close(paths.b).pointerEvents === "none", "Inactive close button is still exposed");
  }
  check(label().querySelector("svg")?.getBoundingClientRect().width === 14, "Missing project icon");
  const hint = () => tab(paths.c).querySelector("kbd");
  const tabName = path => getComputedStyle(tab(path).querySelector(".name"));
  check([paths.a, paths.b, paths.c].every(path => tabName(path).fontWeight === "400"),
    "Repository names should stay regular when selected");
  check(tabName(paths.c).color !== tabName(paths.b).color && tabName(paths.c).color !== tabName(paths.a).color,
    "The selected repository name should stand out by color");
  check(tab(paths.b).querySelector("kbd")?.textContent.endsWith("2") && hint()?.offsetHeight === 18 &&
    getComputedStyle(hint()).fontSize === "14px",
    "The project label displaced the tab shortcuts");
  const key = "oxbow.windows.tabShortcutHints";
  await invoke("set_setting", { key, value: "hold" });
  await page.until(() => !hint(), "shortcut hints hidden until the modifier is held");
  const mac = navigator.platform.startsWith("Mac");
  const modifier = (type, down) => window.dispatchEvent(new KeyboardEvent(type, {
    key: mac ? "Meta" : "Control", metaKey: mac && down, ctrlKey: !mac && down, bubbles: true,
  }));
  modifier("keydown", true);
  await page.until(() => hint()?.textContent.endsWith("3"), "numbered hint while holding the modifier");
  modifier("keyup", false);
  await page.until(() => !hint(), "shortcut hints hidden on release");
  await invoke("set_setting", { key, value: null });
  await page.until(hint, "compact hints restored");
  const target = tab(paths.b);
  target.dispatchEvent(new PointerEvent("pointerenter"));
  const tip = await page.until(() => document.getElementById(target.getAttribute("aria-describedby")), "repository tooltip");
  check(tip.textContent.includes(paths.b.split("/").at(-1)) && tip.textContent.includes("·  main\n" + paths.b),
    "Expected repository name, branch and path");
  target.dispatchEvent(new PointerEvent("pointerleave"));
  check(!tip.isConnected, "Repository tooltip stayed open on leave");
  checkGlow(tab(paths.c).parentElement);
  check(Math.abs(label().getBoundingClientRect().left - tab(paths.a).parentElement.getBoundingClientRect().right - 6) <= 1,
    "Expected 6 px gap before project capsule");
  check(Math.abs(add().getBoundingClientRect().left - tab(paths.c).parentElement.getBoundingClientRect().right) <= 2,
    "Add button is detached from the final expanded tab");
  strip.style.maxWidth = "190px";
  check(strip.scrollWidth > strip.clientWidth &&
    tab(paths.c).parentElement.getBoundingClientRect().width >= 127.5, "Narrow grouped tabs did not scroll at their minimum width");
  check(add().getBoundingClientRect().left >= strip.getBoundingClientRect().right - 1, "Add button overlaps the scrolling strip");
  await page.paint();
  check(tab(paths.b).querySelector("kbd").offsetWidth === 0, "Shortcut hint crowded a narrow tab");
  await page.until(() => strip.parentElement.classList.contains("more-left"), "left overflow shadow");
  strip.scrollLeft = 0;
  await page.until(() => strip.parentElement.classList.contains("more-right") &&
    !strip.parentElement.classList.contains("more-left"), "right overflow shadow");
  checkGlow(tab(paths.c).parentElement);
  strip.style.maxWidth = "";
  await page.paint();
  await invoke("set_setting", { key: "oxbow.repositoryTabTags.styles", value: { blue: { label: "Blue", color: "#3159aa" } } });
  await invoke("set_setting", { key: "oxbow.repositoryTabTags.assignments",
    value: { [paths.a]: "yellow", [paths.b]: "blue", [paths.c]: "yellow" } });
  await page.until(() => {
    const folder = getComputedStyle(tab(paths.b).querySelector("svg"));
    return getComputedStyle(label()).getPropertyValue("--project-color").trim().toLowerCase() === "#3159aa" &&
      folder.stroke === "rgb(49, 89, 170)" && folder.fill === folder.stroke;
  }, "shared customized tab palette");
  await settled();
  checkGlow(tab(paths.c).parentElement, "#3159aa");
  await invoke("set_setting", { key: "oxbow.repositoryTabTags.styles", value: null });
  await page.until(() => getComputedStyle(label()).getPropertyValue("--project-color").trim().toLowerCase() === "#007bed",
    "default tab palette restored");

  await invoke("set_setting", { key: "oxbow.theme.detectSystem", value: false });
  const checkYellowFolders = (theme) => {
    for (const path of [paths.a, paths.c]) {
      const icon = getComputedStyle(tab(path).querySelector("svg"));
      check(icon.fill === "rgb(245, 191, 0)" && icon.stroke === icon.fill && icon.filter === "none",
        `${theme}: ${selected(path) ? "active" : "inactive"} folder tag changed color`);
    }
  };
  for (const [theme, track] of [
    ["vscode-2026/light", "rgb(250, 250, 253)"],
    ["vscode-2026/dark", "rgb(25, 26, 27)"],
    ["ayu/light", "rgb(252, 252, 252)"],
  ]) {
    await invoke("set_setting", { key: "oxbow.theme.manual", value: theme });
    await page.until(() => getComputedStyle(active().querySelector(".strip")).backgroundColor === track, `${theme} tab strip`);
    tab(paths.a).click();
    await page.until(() => selected(paths.a), "active standalone tab");
    await settled();
    checkYellowFolders(theme);
    const standalone = getComputedStyle(tab(paths.a).parentElement, "::before");
    const dark = document.documentElement.dataset.theme === "dark";
    const moreContrast = document.documentElement.dataset.contrast === "more";
    const expectedActive = moreContrast
      ? `color-mix(in srgb, var(--text) 15%, ${track})`
      : dark
        ? `color-mix(in srgb, var(--text) 19%, ${track})`
        : "color-mix(in srgb, var(--text) 10%, var(--win))";
    check(standalone.height === "28px" && standalone.borderRadius === "7px" &&
      standalone.backgroundColor === background(expectedActive) && standalone.boxShadow !== "none",
      `${theme}: wrong standalone selection shape or color`);
    check(!label().parentElement.classList.contains("active-project"),
      `${theme}: project should be inactive while standalone tab is active`);
    check(getComputedStyle(label()).color === background(`color-mix(in srgb, var(--text) ${moreContrast ? 78 : 60}%, ${track})`),
      `${theme}: inactive project label should be dimmed`);
    checkGlow(tab(paths.c).parentElement);
    if (!tab(paths.c).parentElement.matches(":hover")) {
      check(getComputedStyle(tab(paths.c).parentElement, "::before").backgroundColor === "rgba(0, 0, 0, 0)",
        `${theme}: inactive tab obscures the capsule`);
    }
    tab(paths.c).click();
    await page.until(() => selected(paths.c), "active project tab");
    await settled();
    checkYellowFolders(theme);
    check(label().parentElement.classList.contains("active-project"),
      `${theme}: project should be active when its tab is selected`);
    check(getComputedStyle(label()).color === background("var(--text)"),
      `${theme}: active project label should use full text color`);
    const projectFill = getComputedStyle(tab(paths.c).parentElement, "::before");
    check(projectFill.height === "28px" && projectFill.borderRadius === "7px" &&
      projectFill.backgroundColor === background(expectedActive) && projectFill.boxShadow !== "none",
      `${theme}: wrong project selection shape or color`);
    await page.paint();
    const project = label().getBoundingClientRect();
    const window = active().querySelector(".window");
    const sidebarWidth = Number.parseFloat(getComputedStyle(window).getPropertyValue("--sidebar-width"));
    check(project.x >= window.getBoundingClientRect().x + sidebarWidth, "Project begins left of the sidebar divider");
    check(project.height === 34 && getComputedStyle(label()).borderRadius === "10px 0px 0px 10px",
      "Project label must sit in the rounded capsule");
    checkGlow(tab(paths.c).parentElement);
    label().click();
    await page.until(() => label()?.getAttribute("aria-expanded") === "false" && selected(paths.a), "collapsed project and visible fallback");
    await settled();
    check(!tab(paths.b) && !tab(paths.c), "A collapsed project's tabs are visible");
    const counter = label().querySelector(".counter");
    check(counter?.textContent === "2" && counter.offsetWidth >= 16, "Collapsed project has the wrong count");
    check(label().getBoundingClientRect().y === project.y, "Project jumped vertically during collapse");
    check(getComputedStyle(label()).borderRadius === "10px", "Collapsed project must round all four corners");
    checkGlow(label());
    check(!tab(paths.a).querySelector("kbd"), "A lone visible repository should not show a shortcut");
    check(Math.abs(add().getBoundingClientRect().left - label().getBoundingClientRect().right) <= 2, "Add button is detached from the collapsed project");
    label().click();
    await page.until(() => tab(paths.b) && tab(paths.c), "expanded project");
    await settled();
    check(label().querySelector(".counter").offsetWidth === 0, "Expanded project still shows a count");
    check(label().getBoundingClientRect().y === project.y, "Project jumped vertically during expand");
  }

  async function checkWithoutPinnedSidebar() {
    const before = label().getBoundingClientRect().y;
    label().click();
    await page.until(() => label()?.getAttribute("aria-expanded") === "false", "project collapsed");
    check(label().getBoundingClientRect().y === before, "Project jumped while collapsing without a pinned sidebar");
    label().click();
    await page.until(() => label()?.getAttribute("aria-expanded") === "true", "project expanded");
    await settled();
    check(label().getBoundingClientRect().y === before, "Project jumped while expanding without a pinned sidebar");
  }
  await page.click("Hide sidebar");
  await page.until(() => active().querySelector(".window.side-hidden"), "hidden sidebar");
  await checkWithoutPinnedSidebar();
  await page.click("Show sidebar");
  await size(1040);
  await page.until(() => active().querySelector(".window.narrow"), "narrow window");
  await checkWithoutPinnedSidebar();
  await size(1360);
  await page.until(() => active().querySelector(".window:not(.narrow)"), "wide window");

  context(tab(paths.c));
  (await menuItem("Remove from Project")).click();
  await page.until(() => members().length === 1, "tab removed from project");
  await settled();
  check(tab(paths.c), "Removed tab should remain open");
  checkGlow(tab(paths.b).parentElement);
  check((await invoke("list_repo_projects"))[0]?.paths.join("\n") === paths.b, "The catalog still contains the removed tab");
  await drag(tab(paths.c), label, () => selected(paths.c));
  await page.until(() => members().length === 2, "tab dragged into project");
  await drag(tab(paths.c), () => tab(paths.a), () => selected(paths.c));
  await page.until(() => members().length === 1, "tab dragged out of project");
  await drag(label(), () => tab(paths.c));
  await page.until(() => active().querySelector("[data-strip-item]")?.hasAttribute("data-strip-label"), "whole project moved");
  const catalogProjectMenu = async () => {
    await page.click("Repository menu");
    (await menuItem("Projects")).dispatchEvent(new MouseEvent("mouseenter"));
    const project = await menuItem("Payments");
    check(project.getAttribute("aria-haspopup") === "menu", "The project name must open its own submenu");
    project.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", cancelable: true }));
    return page.until(() => active().querySelector('[role="menu"][aria-label="Payments"]'), "project submenu");
  };
  const openProjectMenu = await catalogProjectMenu();
  check(openProjectMenu.querySelector('input[aria-label="Project name"]')?.value === "Payments" &&
    openProjectMenu.querySelector('[aria-label="Blue"][aria-checked="true"]'), "Project editor is missing from the submenu");
  await page.until(() => openProjectMenu.contains(document.activeElement), "keyboard focus in project submenu");
  const green = openProjectMenu.querySelector('[aria-label="Green"]');
  green.click();
  await page.until(() => green.getAttribute("aria-checked") === "true", "project palette updates while submenu stays open");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", cancelable: true }));
  await page.until(() => !openProjectMenu.isConnected && document.activeElement?.textContent.trim() === "Payments", "focus returned to project row");
  document.activeElement.click();
  (await menuItem("Close Project")).click();
  await page.until(() => !label() && !tab(paths.b), "closed project");
  check((await invoke("list_repo_projects")).some(project => project.name === "Payments"), "Closed project was not saved");
  const closedProjectMenu = await catalogProjectMenu();
  check([...closedProjectMenu.querySelectorAll('[role="menuitem"]')].map(item => item.textContent.trim()).join("|") ===
    "Open Project|Delete Project…", "Closed project submenu must offer reopening and deletion");
  (await menuItem("Open Project")).click();
  await page.until(() => label()?.querySelector(".project-name")?.textContent === "Payments" && selected(paths.b), "reopened project");
  await catalogProjectMenu();
  (await menuItem("Open Repository in Project…")).click();
  const existing = await page.until(() => page.all('[aria-label="Open a recent repository"] [role=option]')
    .find(item => item.querySelector(".detail")?.textContent === paths.c), "already open repository in project picker");
  existing.click();
  await page.until(() => members().length === 2, "existing repository added from project picker");
  await catalogProjectMenu();
  (await menuItem("Ungroup Tabs")).click();
  await page.until(() => !label() && tab(paths.b), "ungrouped tabs remain open");
  check(!(await invoke("list_repo_projects")).some(project => project.name === "Payments"), "Ungroup should forget the saved project");

  const order = () => [...active().querySelectorAll("[data-tab-id]")].map(button => button.dataset.tabPath);
  const [first, ...rest] = order();
  await drag(tab(first), () => tab(rest.at(-1)), () => selected(first), true);
  await page.until(() => order().join("\n") === [...rest, first].join("\n"), "standalone tab moved to the last position");
}
