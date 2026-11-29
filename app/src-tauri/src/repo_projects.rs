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
    Save { project: RepoProject },
    Delete { id: String },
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

#[derive(Default)]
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

    fn claim_project(
        &mut self,
        id: &str,
        window: &str,
        saved: Option<&Path>,
    ) -> CommandResult<(String, Option<RepoProject>)> {
        let project = match saved {
            Some(file) => Some(
                read(file)?
                    .into_iter()
                    .find(|project| project.id == id)
                    .ok_or("This project is no longer saved.")?,
            ),
            None => None,
        };
        Ok((self.claim(id, window).to_owned(), project))
    }

    fn change(&mut self, file: &Path, window: &str, change: &ProjectChange) -> CommandResult<()> {
        let id = match change {
            ProjectChange::Save { project }
                if project.valid()
                    && project
                        .paths
                        .iter()
                        .all(|path| crate::session::workdir_key(Path::new(path)).to_string_lossy() == *path) =>
            {
                &project.id
            }
            ProjectChange::Delete { id } if valid_id(id) => id,
            _ => return Err("Invalid repository project.".into()),
        };
        if self.owners.get(id).is_some_and(|owner| owner != window) {
            return Err("This project is open in another window.".into());
        }
        let mut projects = read(file)?;
        match change {
            ProjectChange::Save { project } => {
                if let Some(existing) = projects.iter_mut().find(|existing| existing.id == *id) {
                    *existing = project.clone();
                } else {
                    projects.push(project.clone());
                }
            }
            ProjectChange::Delete { .. } => projects.retain(|existing| existing.id != *id),
        }
        write(file, &projects)?;
        self.release(id, window);
        Ok(())
    }
}

fn write(file: &Path, projects: &[RepoProject]) -> CommandResult<()> {
    let text = serde_json::to_string_pretty(projects).map_err(|error| error.to_string())?;
    settings::replace(file, &(text + "\n")).map_err(|error| format!("Can’t save repository projects: {error}."))
}

fn prune(file: &Path, path: &str) -> CommandResult<bool> {
    let mut projects = read(file)?;
    let mut changed = false;
    for project in &mut projects {
        let before = project.paths.len();
        project.paths.retain(|member| member != path);
        changed |= before != project.paths.len();
    }
    if changed {
        projects.retain(|project| !project.paths.is_empty());
        write(file, &projects)?;
    }
    Ok(changed)
}

fn read(file: &Path) -> CommandResult<Vec<RepoProject>> {
    let contents = match std::fs::read_to_string(file) {
        Ok(contents) => contents,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("Can’t read repository projects: {error}.")),
    };
    let projects: Vec<RepoProject> =
        serde_json::from_str(&contents).map_err(|error| format!("Can’t read repository projects: {error}."))?;
    if !projects
        .iter()
        .enumerate()
        .all(|(index, project)| project.valid() && !projects[..index].iter().any(|other| other.id == project.id))
    {
        return Err("The repository projects file contains an invalid project.".into());
    }
    Ok(projects)
}

fn file(app: &AppHandle) -> CommandResult<PathBuf> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("repository-projects.json"))
        .map_err(|err| err.to_string())
}

pub(crate) fn change(app: &AppHandle, session: &Session, window: &str, change: &ProjectChange) -> CommandResult<()> {
    session
        .projects
        .lock()
        .expect("project lock")
        .change(&file(app)?, window, change)
}

pub(crate) fn changed(app: &AppHandle) {
    let _ = app.emit("repo-projects-changed", ());
}

pub(crate) fn worktree_removed(app: &AppHandle, session: &Session, path: &Path) {
    let result = file(app).and_then(|file| {
        let _lock = session.projects.lock().expect("project lock");
        prune(&file, &path.to_string_lossy())
    });
    if matches!(result, Ok(true)) {
        changed(app);
    }
}

#[tauri::command]
pub(crate) fn list_repo_projects(app: AppHandle) -> CommandResult<Vec<RepoProject>> {
    read(&file(&app)?)
}

#[tauri::command]
pub(crate) fn claim_repo_project(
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
    let file = if saved.unwrap_or(false) {
        Some(file(&app)?)
    } else {
        None
    };
    let (owner, project) = {
        let repositories = session.repositories.lock().expect("session lock");
        if !repositories.contains_window(window.label()) || repositories.tabs_disabled {
            return Err("Repository tabs are unavailable in this window.".into());
        }
        session
            .projects
            .lock()
            .expect("project lock")
            .claim_project(&id, window.label(), file.as_deref())?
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
pub(crate) fn delete_repo_project(
    app: AppHandle,
    window: WebviewWindow,
    session: State<'_, Session>,
    id: String,
) -> CommandResult<()> {
    change(&app, &session, window.label(), &ProjectChange::Delete { id })?;
    changed(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let mut catalog = Catalog::default();
        let mut saved = project("34677e53-59c8-49f0-8a0f-2339b387a0f1");
        assert!(catalog.claim_project(&saved.id, "second", Some(&file)).is_err());
        saved.name = "Current name".into();
        write(&file, std::slice::from_ref(&saved)).unwrap();
        assert_eq!(
            catalog.claim_project(&saved.id, "main", Some(&file)).unwrap(),
            ("main".into(), Some(saved))
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn edits_keep_other_projects_and_preserve_corrupt_files() {
        let dir = std::env::temp_dir().join(format!("oxbow-repo-projects-{}", std::process::id()));
        let file = dir.join("projects.json");
        let first = project("de00a97c-8f15-4f6c-9716-49466df50b59");
        let second = project("a264c552-f109-41f3-ad97-eab3ff8c63e2");
        let mut catalog = Catalog::default();
        catalog.claim(&first.id, "main");
        catalog.claim(&second.id, "second");
        catalog
            .change(&file, "main", &ProjectChange::Save { project: first.clone() })
            .unwrap();
        catalog
            .change(
                &file,
                "second",
                &ProjectChange::Save {
                    project: second.clone(),
                },
            )
            .unwrap();
        assert_eq!(read(&file).unwrap(), vec![first.clone(), second]);
        std::fs::write(&file, "{broken").unwrap();
        assert!(
            catalog
                .change(&file, "main", &ProjectChange::Save { project: first })
                .is_err()
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{broken");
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
