export async function exerciseRepositoryProjects(page, paths) {
  const invoke = (command, payload) => window.__TAURI_INTERNALS__.invoke(command, payload);
  const active = () => document.querySelector(".repo-tab-view.active");
  const tab = (path) => [...active().querySelectorAll("[data-tab-id]")].find(button => button.title === path);
  const label = () => active().querySelector("[data-project-button]");
  const add = () => active().querySelector('[aria-label="Open recent repository"]');
  const menuItem = (text) => page.until(() => [...active().querySelectorAll('[role="menuitem"]')]
    .find(button => button.textContent.trim() === text), text);
  const context = (button) => button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
  const selected = (path) => tab(path)?.getAttribute("aria-current") === "true";
  const check = (value, message) => { if (!value) throw new Error(message); };
  const drag = async (source, destination, ready) => {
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
    const to = target.left + Math.min(8, target.width / 2);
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
  await page.until(() => label()?.textContent.trim() === "Payments", "renamed project");
  check(document.activeElement === label(), "Keyboard renaming did not return focus to the project");
  context(tab(paths.c));
  (await menuItem("Add Tab to Project")).click();
  (await menuItem("Payments")).click();
  await page.until(() => active().querySelectorAll(".project-line").length === 2, "two grouped repositories");
  const [catalogProject] = await invoke("list_repo_projects");
  check(catalogProject?.name === "Payments" && catalogProject.color === "blue" &&
    catalogProject.paths.join("\n") === [paths.b, paths.c].join("\n"), "The catalog does not match the open project");
  const strip = active().querySelector('[data-repo-tab-list][role="toolbar"]');
  check(getComputedStyle(tab(paths.b).nextElementSibling).width === "16px", "Inactive tab is missing its close button");
  const outline = await page.until(() => tab(paths.c).parentElement.querySelector(".project-outline path[stroke]"), "active project outline");
  check(getComputedStyle(outline).strokeWidth === "2px", "Active project tab has the wrong outline width");
  check(getComputedStyle(label().parentElement, "::after").height === "2px", "Expanded project has no line below its label");
  check(Math.abs(add().getBoundingClientRect().left - tab(paths.c).parentElement.getBoundingClientRect().right) <= 1,
    "Add button is detached from the final expanded tab");
  strip.style.maxWidth = "190px";
  check(strip.scrollWidth > strip.clientWidth &&
    tab(paths.c).parentElement.getBoundingClientRect().width >= 127.5, "Narrow grouped tabs did not scroll at their minimum width");
  check(add().getBoundingClientRect().left >= strip.getBoundingClientRect().right - 1, "Add button overlaps the scrolling strip");
  strip.style.maxWidth = "";
  await invoke("set_setting", { key: "oxbow.repositoryTabTags.styles", value: { blue: { label: "Blue", color: "#3159aa" } } });
  await invoke("set_setting", { key: "oxbow.repositoryTabTags.assignments", value: { [paths.b]: "blue" } });
  await page.until(() => {
    const folder = getComputedStyle(tab(paths.b).querySelector("svg"));
    return getComputedStyle(label()).backgroundColor === "rgb(49, 89, 170)" &&
      folder.stroke === "rgb(49, 89, 170)" && folder.fill === folder.stroke;
  }, "shared customized tab palette");
  check(getComputedStyle(active().querySelector(".project-line")).backgroundColor === "rgb(49, 89, 170)", "Project line uses another color");
  await invoke("set_setting", { key: "oxbow.repositoryTabTags.styles", value: null });

  await invoke("set_setting", { key: "oxbow.theme.detectSystem", value: false });
  for (const [theme, track, fill, inactive, border] of [
    ["vscode-2026/light", "rgb(250, 250, 253)", "rgb(255, 255, 255)", "rgba(0, 0, 0, 0)", "rgb(0, 0, 0)"],
    ["vscode-2026/dark", "rgb(25, 26, 27)", "rgb(18, 19, 20)", "rgba(0, 0, 0, 0)", "rgb(57, 148, 188)"],
    ["ayu/light", "rgb(252, 252, 252)", "rgb(252, 252, 252)", "rgb(248, 249, 250)", "rgb(242, 151, 24)"],
  ]) {
    await invoke("set_setting", { key: "oxbow.theme.manual", value: theme });
    await page.until(() => getComputedStyle(active().querySelector(".strip")).backgroundColor === track, `${theme} tab strip`);
    tab(paths.a).click();
    await page.until(() => selected(paths.a), "active standalone tab");
    const standalone = getComputedStyle(tab(paths.a).parentElement, "::before");
    check(standalone.backgroundColor === fill && standalone.boxShadow.includes(border),
      `${theme}: standalone active tab lost its fill or accent`);
    check(getComputedStyle(tab(paths.c).parentElement, "::before").backgroundColor === inactive,
      `${theme}: inactive tab has the wrong background`);

    tab(paths.c).click();
    await page.until(() => selected(paths.c), "active project tab");
    const projectFill = await page.until(() => tab(paths.c).parentElement.querySelector(".project-outline path[fill]:not([fill='none'])"),
      "active project fill");
    check(getComputedStyle(projectFill).fill === fill &&
      getComputedStyle(projectFill.nextElementSibling).stroke === "rgb(0, 123, 237)",
      `${theme}: project active tab lost its theme fill or project outline`);
    await page.paint();
    const project = label().getBoundingClientRect();
    const window = active().querySelector(".window");
    const sidebarWidth = Number.parseFloat(getComputedStyle(window).getPropertyValue("--sidebar-width"));
    check(project.x >= window.getBoundingClientRect().x + sidebarWidth, "Project begins left of the sidebar divider");
    check(getComputedStyle(label()).backgroundColor === "rgb(0, 123, 237)", "Project does not use the tab palette");
    check(getComputedStyle(label()).color === "rgb(255, 255, 255)" && project.height === 20, "Blue project label has the wrong ink or height");
    label().click();
    await page.until(() => label()?.getAttribute("aria-expanded") === "false" && selected(paths.a), "collapsed project and visible fallback");
    check(!tab(paths.b) && !tab(paths.c), "A collapsed project's tabs are visible");
    check(label().getBoundingClientRect().y === project.y, "Project jumped vertically during collapse");
    check(getComputedStyle(label().parentElement, "::after").content === "none", "Collapsed project still has a line");
    check(Math.abs(add().getBoundingClientRect().left - label().getBoundingClientRect().right) <= 1, "Add button is detached from the collapsed project");
    label().click();
    await page.until(() => tab(paths.b) && tab(paths.c), "expanded project");
    check(label().getBoundingClientRect().y === project.y, "Project jumped vertically during expand");
  }

  async function checkWithoutPinnedSidebar() {
    const before = label().getBoundingClientRect().y;
    label().click();
    await page.until(() => label()?.getAttribute("aria-expanded") === "false", "project collapsed");
    check(label().getBoundingClientRect().y === before, "Project jumped while collapsing without a pinned sidebar");
    label().click();
    await page.until(() => label()?.getAttribute("aria-expanded") === "true", "project expanded");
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
  await page.until(() => active().querySelectorAll(".project-line").length === 1, "tab removed from project");
  check(tab(paths.c), "Removed tab should remain open");
  check((await invoke("list_repo_projects"))[0]?.paths.join("\n") === paths.b, "The catalog still contains the removed tab");
  await drag(tab(paths.c), label, () => selected(paths.c));
  await page.until(() => active().querySelectorAll(".project-line").length === 2, "tab dragged into project");
  await drag(tab(paths.c), () => tab(paths.a), () => selected(paths.c));
  await page.until(() => active().querySelectorAll(".project-line").length === 1, "tab dragged out of project");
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
  await page.until(() => label()?.textContent.trim() === "Payments" && selected(paths.b), "reopened project");
  await catalogProjectMenu();
  (await menuItem("Open Repository in Project…")).click();
  const existing = await page.until(() => page.all('[aria-label="Open a recent repository"] [role=option]')
    .find(item => item.querySelector(".detail")?.textContent === paths.c), "already open repository in project picker");
  existing.click();
  await page.until(() => active().querySelectorAll(".project-line").length === 2, "existing repository added from project picker");
  await catalogProjectMenu();
  (await menuItem("Ungroup Tabs")).click();
  await page.until(() => !label() && tab(paths.b), "ungrouped tabs remain open");
  check(!(await invoke("list_repo_projects")).some(project => project.name === "Payments"), "Ungroup should forget the saved project");
}
