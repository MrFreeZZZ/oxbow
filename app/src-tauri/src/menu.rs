//! Oxbow's repository and navigation commands in the macOS menu bar. The window used
//! last says which commands it has, their titles and keys (set_menu); a command picked in the
//! menu goes back to that window as a "menu-command" event, as if its key were pressed there.
//! The menu bar has them all from the start, greyed out (menu.json, the front end's menus with
//! no window yet): put in before macOS shows the menu, as menus added later show only once the
//! pointer passes over them. Only the Mac has a menu bar; elsewhere set_menu finds no menu and
//! does nothing.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::Deserialize;
use tauri::menu::{IsMenuItem, Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Emitter, Manager, Wry};

/// A command, a submenu, a separator when `id` is "-", or the dynamic Open Recent.
#[derive(Deserialize, Clone, PartialEq)]
pub struct MenuCommand {
    id: String,
    #[serde(default)]
    title: String,
    #[serde(default)]
    enabled: bool,
    accelerator: Option<String>,
    #[serde(default)]
    hidden: bool,
    #[serde(default)]
    items: Vec<MenuCommand>,
}

/// One menu of the menu bar and its commands, in order.
#[derive(Deserialize, Clone, PartialEq)]
pub struct MenuPart {
    title: String,
    items: Vec<MenuCommand>,
}

/// The commands put in the menu bar, by id, and Open Recent.
#[derive(Default)]
pub struct MenuState {
    built: Mutex<Option<Built>>,
    recent_revision: AtomicU64,
}

struct Built {
    commands: HashMap<String, MenuItem<Wry>>,
    /// What each command shows now, so only changes go to the menu.
    shown: HashMap<String, MenuCommand>,
    placements: HashMap<String, Placement>,
    recent: Option<Submenu<Wry>>,
}

struct Placement {
    menu: Submenu<Wry>,
    /// The app's first item, after any commands supplied by the system menu.
    start: usize,
}

/// Prefix of the ids of commands from the front end.
const COMMAND: &str = "cmd:";
/// Prefix of the ids of Open Recent's repositories: the rest is the folder.
const RECENT: &str = "recent:";
const CLEAR_RECENT: &str = "recent-clear";

/// The menus as appMenu.ts makes them before any window says what it can run; a UI test keeps
/// this file the same as appMenu.ts.
#[cfg(any(target_os = "macos", test))]
const AT_START: &str = include_str!("menu.json");

/// All the commands in the menu bar being made, greyed out, until the first window shows its own.
/// Open Recent stays empty: Tauri can't find the list's file yet, setup fills it (recent_changed).
#[cfg(target_os = "macos")]
pub fn put_at_start(app: &AppHandle, menu: &Menu<Wry>) -> Result<(), String> {
    let menus: Vec<MenuPart> = serde_json::from_str(AT_START).map_err(|err| err.to_string())?;
    show(app, menu, &app.state::<MenuState>(), menus)
}

/// The window in front shows its commands in the menu bar.
#[tauri::command]
pub fn set_menu(app: AppHandle, state: tauri::State<'_, MenuState>, menus: Vec<MenuPart>) -> Result<(), String> {
    let Some(menu) = app.menu() else { return Ok(()) };
    let first = state.built.lock().expect("menu lock").is_none();
    show(&app, &menu, &state, menus)?;
    if first {
        recent_changed(&app);
    }
    Ok(())
}

/// Put the commands in the menu bar the first time, and show what they are now after that.
fn show(app: &AppHandle, menu: &Menu<Wry>, state: &MenuState, menus: Vec<MenuPart>) -> Result<(), String> {
    let mut built = state.built.lock().expect("menu lock");
    if let Some(built) = built.as_mut() {
        for part in &menus {
            if let Some(placement) = built.placements.get(&part.title) {
                let Placement { menu, start } = placement;
                update_items(menu.clone(), *start, &part.items, built).map_err(|err| err.to_string())?;
            }
        }
        return Ok(());
    }
    let mut made = Built {
        commands: HashMap::new(),
        shown: HashMap::new(),
        placements: HashMap::new(),
        recent: None,
    };
    let bar = menu.items().map_err(|err| err.to_string())?;
    let submenu = |title: &str| {
        bar.iter()
            .filter_map(MenuItemKind::as_submenu)
            .find(|submenu| submenu.text().is_ok_and(|text| text == title))
            .cloned()
    };
    for part in &menus {
        let items = build_items(app, &part.items, &mut made).map_err(|err| err.to_string())?;
        let refs: Vec<&dyn IsMenuItem<Wry>> = items.iter().map(|item| item as &dyn IsMenuItem<Wry>).collect();
        let placement = put_part(app, menu, submenu(&part.title), &part.title, &refs).map_err(|err| err.to_string())?;
        made.placements.insert(part.title.clone(), placement);
    }
    *built = Some(made);
    Ok(())
}

fn put_part(
    app: &AppHandle,
    bar: &Menu<Wry>,
    existing: Option<Submenu<Wry>>,
    title: &str,
    items: &[&dyn IsMenuItem<Wry>],
) -> tauri::Result<Placement> {
    let Some(menu) = existing else {
        // A menu of its own, before Window and Help.
        let menu = Submenu::with_items(app, title, true, items)?;
        bar.insert(&menu, bar.items()?.len().saturating_sub(2))?;
        return Ok(Placement { menu, start: 0 });
    };
    if title == "File" || title == "View" {
        // Before Close Window or Toggle Full Screen.
        menu.insert_items(items, 0)?;
        if title == "View" {
            menu.insert(&PredefinedMenuItem::separator(app)?, items.len())?;
        }
        return Ok(Placement { menu, start: 0 });
    }
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    let start = menu.items()?.len();
    menu.append_items(items)?;
    Ok(Placement { menu, start })
}

fn build_items(app: &AppHandle, commands: &[MenuCommand], built: &mut Built) -> tauri::Result<Vec<MenuItemKind<Wry>>> {
    let mut items = Vec::new();
    for command in commands {
        let item = match command.id.as_str() {
            "-" => MenuItemKind::Predefined(PredefinedMenuItem::separator(app)?),
            "recent" => {
                let recent = Submenu::with_id(app, "recent", "Open Recent", true)?;
                built.recent = Some(recent.clone());
                MenuItemKind::Submenu(recent)
            }
            id if !command.items.is_empty() => {
                let menu = Submenu::with_id(app, id, &command.title, true)?;
                let children = build_items(app, &command.items, built)?;
                let refs: Vec<&dyn IsMenuItem<Wry>> =
                    children.iter().map(|item| item as &dyn IsMenuItem<Wry>).collect();
                menu.append_items(&refs)?;
                built.placements.insert(
                    id.to_owned(),
                    Placement {
                        menu: menu.clone(),
                        start: 0,
                    },
                );
                MenuItemKind::Submenu(menu)
            }
            id => {
                let item = |accelerator: Option<&str>| {
                    MenuItem::with_id(
                        app,
                        format!("{COMMAND}{id}"),
                        &command.title,
                        command.enabled,
                        accelerator,
                    )
                };
                let item = item(command.accelerator.as_deref()).or_else(|_| item(None))?;
                built.commands.insert(id.to_owned(), item.clone());
                built.shown.insert(id.to_owned(), command.clone());
                MenuItemKind::MenuItem(item)
            }
        };
        if !command.hidden {
            items.push(item);
        }
    }
    Ok(items)
}

/// Only insertion uses the desired index. Removal targets the previous handle,
/// even if AppKit supplied extra items or an earlier menu update failed.
fn positions(mut at: usize, commands: &[MenuCommand]) -> impl Iterator<Item = (usize, &MenuCommand)> {
    commands.iter().map(move |command| {
        let index = at;
        at += usize::from(!command.hidden);
        (index, command)
    })
}

fn update_items(menu: Submenu<Wry>, start: usize, commands: &[MenuCommand], built: &mut Built) -> tauri::Result<()> {
    for (at, command) in positions(start, commands) {
        if let Some(placement) = built.placements.get(&command.id) {
            update_items(placement.menu.clone(), placement.start, &command.items, built)?;
        }
        if let Some((item, shown)) = built.commands.get(&command.id).zip(built.shown.get_mut(&command.id))
            && shown != command
        {
            if command.title != shown.title {
                item.set_text(&command.title)?;
            }
            if command.enabled != shown.enabled {
                item.set_enabled(command.enabled)?;
            }
            // A key the menu can't take leaves the command without one.
            if command.accelerator != shown.accelerator && item.set_accelerator(command.accelerator.as_deref()).is_err()
            {
                item.set_accelerator(None::<&str>)?;
            }
            if shown.hidden && !command.hidden {
                menu.insert(item, at)?;
            } else if !shown.hidden && command.hidden {
                menu.remove(item)?;
            }
            *shown = command.clone();
        }
    }
    Ok(())
}

/// Open Recent lists the repositories again, after the list changed.
pub fn recent_changed(app: &AppHandle) {
    let state = app.state::<MenuState>();
    let recent = state
        .built
        .lock()
        .expect("menu lock")
        .as_ref()
        .and_then(|b| b.recent.clone());
    if let Some(recent) = recent {
        let revision = state.recent_revision.fetch_add(1, Ordering::Relaxed) + 1;
        let worker = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let (shown, can_clear) = recent_items(&worker);
            let app = worker.clone();
            let _ = worker.run_on_main_thread(move || {
                if app.state::<MenuState>().recent_revision.load(Ordering::Relaxed) == revision {
                    fill_recent(&app, &recent, &shown, can_clear);
                }
            });
        });
    }
}

type RecentItems = (Vec<(String, String)>, bool);

fn recent_items(app: &AppHandle) -> RecentItems {
    // The menu hides missing paths, so skip the Welcome screen's relocation scan.
    let repos = crate::recent::read_recent(app);
    let can_clear = !repos.is_empty();
    let shown: Vec<_> = repos
        .into_iter()
        .map(|repo| repo.path)
        .filter(|path| Path::new(path).is_dir())
        .take(15)
        .map(|path| {
            let name = Path::new(&path)
                .file_name()
                .map_or_else(|| path.clone(), |n| n.to_string_lossy().into_owned());
            (name, path)
        })
        .collect();
    (shown, can_clear)
}

#[tauri::command]
pub async fn recent_menu(app: AppHandle) -> Result<RecentItems, String> {
    tauri::async_runtime::spawn_blocking(move || recent_items(&app))
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub fn clear_recent_menu(app: AppHandle) -> crate::CommandResult<()> {
    // The repositories open now stay, as Clear in the Welcome window keeps the open one.
    let keep = app
        .state::<crate::session::Session>()
        .repositories
        .lock()
        .expect("session lock")
        .open_paths()
        .map(|path| path.display().to_string())
        .collect();
    crate::recent::clear_recent(app, keep)
}

fn fill_recent(app: &AppHandle, recent: &Submenu<Wry>, shown: &[(String, String)], can_clear: bool) {
    while let Ok(Some(_)) = recent.remove_at(0) {}
    for (name, path) in shown {
        let duplicate = shown.iter().any(|(other, dir)| other == name && dir != path);
        let title = recent_title(name, path, duplicate);
        if let Ok(item) = MenuItem::with_id(app, format!("{RECENT}{path}"), title, true, None::<&str>) {
            let _ = recent.append(&item);
        }
    }
    if let Ok(separator) = PredefinedMenuItem::separator(app) {
        let _ = recent.append(&separator);
    }
    if let Ok(clear) = MenuItem::with_id(app, CLEAR_RECENT, "Clear Menu", can_clear, None::<&str>) {
        let _ = recent.append(&clear);
    }
}

fn recent_title(name: &str, path: &str, duplicate: bool) -> String {
    if duplicate && let Some(parent) = Path::new(path).parent().filter(|parent| !parent.as_os_str().is_empty()) {
        return format!("{name} — {}", parent.display());
    }
    name.to_owned()
}

/// A command picked in the menu bar: to the window used last.
pub fn picked(app: &AppHandle, id: &str, focused: Option<String>) {
    let target = focused.unwrap_or_else(|| "main".to_owned());
    if let Some(command) = id.strip_prefix(COMMAND) {
        let session = app.state::<crate::session::Session>();
        if let Ok(Some(address)) = session.resolve(&target, None) {
            session.emit_repo(app, &address, "menu-command", command, true);
        } else {
            let _ = app.emit_to(&target, "menu-command", command);
        }
    } else if let Some(path) = id.strip_prefix(RECENT) {
        let _ = app.emit_to(&target, "menu-open", path);
    } else if id == CLEAR_RECENT
        && let Err(err) = clear_recent_menu(app.clone())
    {
        eprintln!("{err}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_menu_keeps_push_and_publish_in_the_same_position() {
        let mut menus: Vec<MenuPart> = serde_json::from_str(AT_START).unwrap();
        let items = &mut menus.iter_mut().find(|menu| menu.title == "Repository").unwrap().items;
        let visible = |items: &[MenuCommand]| {
            positions(3, items)
                .filter(|(_, c)| !c.hidden)
                .map(|(i, c)| (i, c.id.clone()))
                .collect::<Vec<_>>()
        };
        let before = visible(items);
        assert!(before.iter().all(|(_, id)| id != "publish" && id != "resolve"));
        let push = before.iter().position(|(_, id)| id == "push").unwrap();
        for item in &mut *items {
            match item.id.as_str() {
                "push" => item.hidden = true,
                "publish" | "resolve" => item.hidden = false,
                _ => {}
            }
        }
        let after = visible(items);
        assert_eq!(after[push], (before[push].0, "publish".to_owned()));
        assert!(after.iter().all(|(_, id)| id != "push"));
        assert_eq!(after.len(), before.len() + 1);
        assert_eq!(
            after.iter().find(|(_, id)| id == "resolve").unwrap().0 + 1,
            after.iter().find(|(_, id)| id == "fixMistake").unwrap().0
        );
    }

    #[test]
    fn open_recent_distinguishes_matching_names_only() {
        assert_eq!(recent_title("app", "projects/app", false), "app");
        assert_eq!(recent_title("app", "projects/app", true), "app — projects");
    }
}
