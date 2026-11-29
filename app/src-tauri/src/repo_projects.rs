use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::{CommandResult, session::Session, settings};

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub(crate) struct RepoProject {
    id: String,
    name: String,
    color: String,
    paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum ProjectChange {
    Update {
        projects: Vec<RepoProject>,
        removed: Vec<String>,
    },
    Save {
        project: RepoProject,
    },
    Delete {
        id: String,
    },
}

fn valid_id(id: &str) -> bool {
    let parts: Vec<_> = id.split('-').collect();
    parts.len() == 5
        && parts
            .iter()
            .zip([8, 4, 4, 4, 12])
            .all(|(part, length)| part.len() == length && part.bytes().all(|byte| byte.is_ascii_hexdigit()))
}

impl RepoProject {
    fn valid(&self) -> bool {
        valid_id(&self.id)
            && self.name.chars().count() <= 64
            && !self
                .name
                .chars()
                .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
            && matches!(
                self.color.as_str(),
                "red" | "orange" | "yellow" | "green" | "blue" | "purple" | "gray"
            )
            && !self.paths.is_empty()
            && self.paths.len() <= 16_384
            && self
                .paths
                .iter()
                .all(|path| Path::new(path).is_absolute() && !path.contains('\0') && path.len() <= 131_072)
            && self.paths.iter().collect::<HashSet<_>>().len() == self.paths.len()
    }
}

#[derive(Clone, Default, PartialEq, Eq)]
pub(crate) struct Catalog {
    owners: HashMap<String, String>,
}

#[derive(Serialize)]
pub(crate) struct ProjectClaim {
    owned: bool,
    project: Option<RepoProject>,
}

impl Catalog {
    fn claim(&mut self, id: &str, window: &str) -> &str {
        self.owners.entry(id.into()).or_insert_with(|| window.into())
    }

    fn release(&mut self, id: &str, window: &str) {
        if self.owners.get(id).is_some_and(|owner| owner == window) {
            self.owners.remove(id);
        }
    }

    pub(crate) fn release_window(&mut self, window: &str) {
        self.owners.retain(|_, owner| owner != window);
    }

    pub(crate) fn release_all(&mut self) {
        self.owners.clear();
    }

    fn prepare(&self, file: &Path, window: &str, change: &ProjectChange) -> CommandResult<(String, Vec<String>)> {
        let (updates, removed, closing) = match change {
            ProjectChange::Update { projects, removed } => (projects.as_slice(), removed.as_slice(), None),
            ProjectChange::Save { project } => (std::slice::from_ref(project), &[][..], Some(&project.id)),
            ProjectChange::Delete { id } => (&[][..], std::slice::from_ref(id), None),
        };
        let mut ids = HashSet::new();
        for id in updates.iter().map(|project| &project.id).chain(removed) {
            if !valid_id(id) || !ids.insert(id) {
                return Err("Invalid repository project.".into());
            }
            let owner = self.owners.get(id);
            if owner.is_some_and(|owner| owner != window) {
                return Err("This project is open in another window.".into());
            }
            if matches!(change, ProjectChange::Update { .. }) && owner.is_none() {
                return Err("This project is no longer open in this window.".into());
            }
        }
        let mut paths = HashSet::new();
        for project in updates {
            if !project.valid()
                || !project.paths.iter().all(|path| {
                    paths.insert(path) && crate::session::workdir_key(Path::new(path)).to_string_lossy() == *path
                })
            {
                return Err("Invalid repository project.".into());
            }
        }
        let (mut projects, invalid) = read_entries(file)?;
        if invalid
            .iter()
            .any(|entry| entry_id(entry).is_some_and(|id| ids.iter().any(|known| known.as_str() == id)))
        {
            return Err("The repository projects file contains an invalid entry for this project.".into());
        }
        projects.retain(|project| !removed.contains(&project.id));
        for existing in projects.iter_mut().filter(|project| !ids.contains(&project.id)) {
            if existing.paths.iter().any(|path| paths.contains(path)) {
                if self.owners.contains_key(&existing.id) {
                    return Err("A repository is already in an open project.".into());
                }
                existing.paths.retain(|path| !paths.contains(path));
            }
        }
        projects.retain(|project| !project.paths.is_empty());
        for project in updates {
            if let Some(existing) = projects.iter_mut().find(|existing| existing.id == project.id) {
                *existing = project.clone();
            } else {
                projects.push(project.clone());
            }
        }
        Ok((
            encode(&projects, invalid)?,
            removed.iter().chain(closing).cloned().collect(),
        ))
    }
}

fn encode(projects: &[RepoProject], invalid: Vec<serde_json::Value>) -> CommandResult<String> {
    let mut entries = projects
        .iter()
        .map(serde_json::to_value)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())?;
    entries.extend(invalid);
    let text = serde_json::to_string_pretty(&entries).map_err(|error| error.to_string())?;
    Ok(text + "\n")
}

fn save_error(error: std::io::Error) -> String {
    format!("Can’t save repository projects: {error}.")
}

fn prune(file: &Path, path: &str) -> CommandResult<bool> {
    let (mut projects, invalid) = read_entries(file)?;
    let mut changed = false;
    for project in &mut projects {
        let before = project.paths.len();
        project.paths.retain(|member| member != path);
        changed |= before != project.paths.len();
    }
    if changed {
        projects.retain(|project| !project.paths.is_empty());
        settings::replace(file, &encode(&projects, invalid)?).map_err(save_error)?;
    }
    Ok(changed)
}

fn read(file: &Path) -> CommandResult<Vec<RepoProject>> {
    read_entries(file).map(|(projects, _)| projects)
}

fn saved_project(file: &Path, id: &str) -> CommandResult<RepoProject> {
    let mut projects = read(file)?;
    let at = projects
        .iter()
        .position(|project| project.id == id)
        .ok_or("This project is no longer saved.")?;
    let project = projects.swap_remove(at);
    if projects
        .iter()
        .any(|other| other.paths.iter().any(|path| project.paths.contains(path)))
    {
        return Err("This project shares repositories with another saved project.".into());
    }
    Ok(project)
}

fn entry_id(entry: &serde_json::Value) -> Option<&str> {
    entry.get("id")?.as_str()
}

fn read_entries(file: &Path) -> CommandResult<(Vec<RepoProject>, Vec<serde_json::Value>)> {
    let contents = match std::fs::read_to_string(file) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok((Vec::new(), Vec::new())),
        Err(error) => return Err(format!("Can’t read repository projects: {error}.")),
    };
    let entries: Vec<serde_json::Value> =
        serde_json::from_str(&contents).map_err(|error| format!("Can’t read repository projects: {error}."))?;
    let mut ids = HashSet::new();
    let mut repeated = HashSet::new();
    for id in entries.iter().filter_map(entry_id) {
        if !ids.insert(id) {
            repeated.insert(id.to_owned());
        }
    }
    let mut projects = Vec::new();
    let mut invalid = Vec::new();
    for entry in entries {
        match RepoProject::deserialize(&entry) {
            Ok(project) if project.valid() && !repeated.contains(&project.id) => projects.push(project),
            _ => invalid.push(entry),
        }
    }
    Ok((projects, invalid))
}

fn file(app: &AppHandle) -> CommandResult<PathBuf> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("repository-projects.json"))
        .map_err(|err| err.to_string())
}

pub(crate) fn with_change<T>(
    app: &AppHandle,
    session: &Session,
    window: &str,
    change: &ProjectChange,
    run: impl FnOnce(&mut dyn FnMut() -> CommandResult<()>) -> CommandResult<T>,
) -> CommandResult<T> {
    let _write = session.project_writes.lock().expect("project writes lock");
    let snapshot = session.projects.lock().expect("project lock").clone();
    let file = file(app)?;
    let (text, releases) = snapshot.prepare(&file, window, change)?;
    let mut staged = settings::stage_replace(&file, &text).map_err(save_error)?;
    // The session lock covers validation and the rename without reading or writing the JSON under it.
    run(&mut || {
        let mut catalog = session.projects.lock().expect("project lock");
        if *catalog != snapshot {
            return Err("The open projects changed. Try again.".into());
        }
        staged.commit().map_err(save_error)?;
        for id in &releases {
            catalog.release(id, window);
        }
        Ok(())
    })
}

pub(crate) fn changed(app: &AppHandle) {
    let _ = app.emit("repo-projects-changed", ());
}

pub(crate) fn worktree_removed(app: &AppHandle, session: &Session, path: &Path) {
    let result = file(app).and_then(|file| {
        let _lock = session.project_writes.lock().expect("project writes lock");
        prune(&file, &path.to_string_lossy())
    });
    if matches!(result, Ok(true)) {
        changed(app);
    }
}

#[tauri::command]
pub(crate) async fn list_repo_projects(app: AppHandle) -> CommandResult<Vec<RepoProject>> {
    read(&file(&app)?)
}

#[tauri::command]
pub(crate) async fn claim_repo_project(
    app: AppHandle,
    window: WebviewWindow,
    session: State<'_, Session>,
    id: String,
    focus: Option<bool>,
    saved: Option<bool>,
) -> CommandResult<ProjectClaim> {
    if !valid_id(&id) {
        return Err("Invalid repository project.".into());
    }
    let _topology = session.topology()?;
    let (owner, project) = {
        let _write = session.project_writes.lock().expect("project writes lock");
        let project = if saved.unwrap_or(false) {
            Some(saved_project(&file(&app)?, &id)?)
        } else {
            None
        };
        let repositories = session.repositories.lock().expect("session lock");
        if !repositories.contains_window(window.label()) || repositories.tabs_disabled {
            return Err("Repository tabs are unavailable in this window.".into());
        }
        let owner = session
            .projects
            .lock()
            .expect("project lock")
            .claim(&id, window.label())
            .to_owned();
        (owner, project)
    };
    if owner == window.label() {
        return Ok(ProjectClaim { owned: true, project });
    }
    if focus.unwrap_or(true)
        && let Some(owner) = app.get_webview_window(&owner)
    {
        let _ = owner.unminimize();
        owner.set_focus().map_err(|error| error.to_string())?;
    }
    Ok(ProjectClaim {
        owned: false,
        project: None,
    })
}

#[tauri::command]
pub(crate) fn release_repo_project(window: WebviewWindow, session: State<'_, Session>, id: String) {
    session
        .projects
        .lock()
        .expect("project lock")
        .release(&id, window.label());
}

#[tauri::command]
pub(crate) async fn delete_repo_project(
    app: AppHandle,
    window: WebviewWindow,
    session: State<'_, Session>,
    id: String,
) -> CommandResult<()> {
    with_change(
        &app,
        &session,
        window.label(),
        &ProjectChange::Delete { id },
        |commit| commit(),
    )?;
    changed(&app);
    Ok(())
}

#[tauri::command]
pub(crate) async fn update_repo_projects(
    app: AppHandle,
    window: WebviewWindow,
    session: State<'_, Session>,
    change: ProjectChange,
) -> CommandResult<()> {
    let ProjectChange::Update { .. } = &change else {
        return Err("Invalid repository project update.".into());
    };
    let _topology = session.topology()?;
    {
        let repositories = session.repositories.lock().expect("session lock");
        if !repositories.contains_window(window.label()) || repositories.tabs_disabled {
            return Err("Repository tabs are unavailable in this window.".into());
        }
    }
    with_change(&app, &session, window.label(), &change, |commit| commit())?;
    changed(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(file: &Path, projects: &[RepoProject]) -> CommandResult<()> {
        settings::replace(file, &encode(projects, Vec::new())?).map_err(save_error)
    }

    fn change(catalog: &mut Catalog, file: &Path, window: &str, change: &ProjectChange) -> CommandResult<()> {
        let (text, releases) = catalog.prepare(file, window, change)?;
        settings::replace(file, &text).map_err(save_error)?;
        for id in releases {
            catalog.release(&id, window);
        }
        Ok(())
    }

    fn project(id: &str) -> RepoProject {
        RepoProject {
            id: id.into(),
            name: "Payments".into(),
            color: "blue".into(),
            paths: vec![
                std::env::temp_dir()
                    .canonicalize()
                    .unwrap()
                    .join("repo")
                    .to_string_lossy()
                    .into_owned(),
            ],
        }
    }

    #[test]
    fn only_one_window_can_claim_a_project() {
        let mut catalog = Catalog::default();
        let id = "34677e53-59c8-49f0-8a0f-2339b387a0f1";
        assert_eq!(catalog.claim(id, "main"), "main");
        assert_eq!(catalog.claim(id, "second"), "main");
        catalog.release_window("main");
        assert_eq!(catalog.claim(id, "second"), "second");
        catalog.release_all();
        assert_eq!(catalog.claim(id, "main"), "main");
    }

    #[test]
    fn claiming_a_saved_project_uses_the_current_catalog_and_refuses_deleted_entries() {
        let dir = std::env::temp_dir().join(format!("oxbow-project-claim-{}", std::process::id()));
        let file = dir.join("projects.json");
        let mut saved = project("34677e53-59c8-49f0-8a0f-2339b387a0f1");
        assert!(saved_project(&file, &saved.id).is_err());
        saved.name = "Current name".into();
        write(&file, std::slice::from_ref(&saved)).unwrap();
        assert_eq!(saved_project(&file, &saved.id).unwrap(), saved);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn edits_keep_other_projects_and_preserve_corrupt_files() {
        let dir = std::env::temp_dir().join(format!("oxbow-repo-projects-{}", std::process::id()));
        let file = dir.join("projects.json");
        let first = project("de00a97c-8f15-4f6c-9716-49466df50b59");
        let mut second = project("a264c552-f109-41f3-ad97-eab3ff8c63e2");
        second.paths[0].push_str("-second");
        let mut catalog = Catalog::default();
        catalog.claim(&first.id, "main");
        catalog.claim(&second.id, "second");
        change(
            &mut catalog,
            &file,
            "main",
            &ProjectChange::Save { project: first.clone() },
        )
        .unwrap();
        change(
            &mut catalog,
            &file,
            "second",
            &ProjectChange::Save {
                project: second.clone(),
            },
        )
        .unwrap();
        assert_eq!(read(&file).unwrap(), vec![first.clone(), second]);
        std::fs::write(&file, "{broken").unwrap();
        assert!(change(&mut catalog, &file, "main", &ProjectChange::Save { project: first }).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{broken");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn moving_a_folder_updates_the_catalog_without_releasing_the_open_project() {
        let dir = std::env::temp_dir().join(format!("oxbow-project-transfer-{}", std::process::id()));
        let file = dir.join("projects.json");
        let mut old = project("34677e53-59c8-49f0-8a0f-2339b387a0f1");
        let mut new = project("de00a97c-8f15-4f6c-9716-49466df50b59");
        old.paths.push(format!("{}-other", old.paths[0]));
        new.name = "Billing".into();
        write(&file, std::slice::from_ref(&old)).unwrap();
        let mut catalog = Catalog::default();
        catalog.claim(&new.id, "main");
        catalog.claim(&old.id, "second");
        let update = ProjectChange::Update {
            projects: vec![new.clone()],
            removed: Vec::new(),
        };
        assert!(change(&mut catalog, &file, "main", &update).is_err());
        assert_eq!(read(&file).unwrap(), vec![old.clone()]);
        catalog.release(&old.id, "second");
        change(&mut catalog, &file, "main", &update).unwrap();
        assert_eq!(catalog.claim(&new.id, "second"), "main");
        old.paths.remove(0);
        assert_eq!(read(&file).unwrap(), vec![old, new]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_invalid_catalog_entry_does_not_block_other_projects_or_get_overwritten() {
        let dir = std::env::temp_dir().join(format!("oxbow-project-invalid-entry-{}", std::process::id()));
        let file = dir.join("projects.json");
        let mut valid = project("34677e53-59c8-49f0-8a0f-2339b387a0f1");
        let broken_id = "de00a97c-8f15-4f6c-9716-49466df50b59";
        let broken = serde_json::json!({ "id": broken_id, "paths": 12 });
        settings::replace(&file, &encode(&[valid.clone()], vec![broken.clone()]).unwrap()).unwrap();
        let mut catalog = Catalog::default();
        valid.name = "Billing".into();
        change(
            &mut catalog,
            &file,
            "main",
            &ProjectChange::Save { project: valid.clone() },
        )
        .unwrap();
        assert_eq!(read_entries(&file).unwrap(), (vec![valid], vec![broken]));
        assert!(
            change(
                &mut catalog,
                &file,
                "main",
                &ProjectChange::Delete { id: broken_id.into() }
            )
            .is_err()
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn removing_a_worktree_prunes_saved_members_and_empty_projects() {
        let dir = std::env::temp_dir().join(format!("oxbow-project-prune-{}", std::process::id()));
        let file = dir.join("projects.json");
        let a = project("34677e53-59c8-49f0-8a0f-2339b387a0f1");
        let mut b = project("de00a97c-8f15-4f6c-9716-49466df50b59");
        b.paths
            .push(std::env::temp_dir().join("other").to_string_lossy().into_owned());
        write(&file, &[a.clone(), b.clone()]).unwrap();
        assert!(prune(&file, &a.paths[0]).unwrap());
        let saved = read(&file).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].id, b.id);
        assert_eq!(saved[0].paths, b.paths[1..]);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
