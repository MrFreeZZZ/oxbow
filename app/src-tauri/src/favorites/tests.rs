use super::*;
use serde_json::{Value, json};
use std::fs;
use std::process::Command;

fn git(path: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(path)
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "tag.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

fn init(path: &Path, formats: &[&str]) -> Repo {
    fs::create_dir_all(path).unwrap();
    git(path, &[&["init", "-qb", "main"][..], formats].concat());
    fs::write(path.join(" Привет world.txt"), "hello").unwrap();
    git(path, &["add", "-A"]);
    git(path, &["commit", "-qm", "first"]);
    Repo::open(path).unwrap()
}

fn read(file: &Path, repo: &Repo) -> Value {
    serde_json::to_value(access(file, repo, None, || Ok(())).unwrap().0).unwrap()
}

fn request(repo: &Repo, revision: u64, change: Value) -> Request {
    let input = json!({"repositoryKey":repository_key(repo).unwrap(),"expectedRevision":revision,"change":change});
    let request: Request = serde_json::from_value(input.clone()).unwrap();
    assert!(
        serde_json::to_value(&request).unwrap() == input,
        "Favorites request changed on round trip"
    );
    request
}

fn change(file: &Path, repo: &Repo, revision: u64, op: Value) -> CommandResult<Value> {
    let request = request(repo, revision, op);
    access(file, repo, Some(request), || Ok(())).map(|(snapshot, _)| serde_json::to_value(snapshot).unwrap())
}

fn add(key: Value, note: &str) -> Value {
    json!({"kind":"add","target":{"key":key,"label":"title"},"note":note})
}

fn path() -> Value {
    json!({"kind":"file","path":" Привет world.txt"})
}

fn branch(name: &str) -> Value {
    json!({"kind":"branch","ref":name})
}

#[test]
fn reopen_and_reject_corrupt_or_unwritable_storage() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    assert_eq!(read(&file, &repo)["revision"], 0);
    assert!(!file.exists());
    let saved = change(&file, &repo, 0, add(path(), " 🌟\nline\t")).unwrap();
    assert_eq!(saved["entries"][0]["note"], " 🌟\nline\t");
    assert_eq!(saved["entries"][0]["key"], path());
    assert_eq!(read(&file, &repo.reopen().unwrap()), saved);
    let lock = file.with_extension("lock");
    fs::rename(&lock, dir.path().join("old-lock")).unwrap();
    fs::create_dir(&lock).unwrap();
    let bytes = fs::read(&file).unwrap();
    assert!(change(&file, &repo, 1, json!({"kind":"clear"})).is_err());
    assert_eq!(fs::read(&file).unwrap(), bytes);
    fs::remove_dir(lock).unwrap();
    for invalid in [
        "",
        "{",
        r#"{"version":2,"repositories":{}}"#,
        r#"{"version":1,"repositories":{"repo":{}}}"#,
    ] {
        fs::write(&file, invalid).unwrap();
        assert!(access(&file, &repo, None, || Ok(())).is_err());
        assert!(change(&file, &repo, 0, add(path(), "private")).is_err());
        assert_eq!(fs::read_to_string(&file).unwrap(), invalid);
    }
}

#[test]
fn concurrent_worktrees_share_a_revision_and_clones_do_not() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    git(repo.workdir(), &["worktree", "add", "--detach", "../linked"]);
    let linked = Repo::open(dir.path().join("linked")).unwrap();
    git(dir.path(), &["clone", "repo", "clone"]);
    let clone = Repo::open(dir.path().join("clone")).unwrap();
    let write = |r: &Repo| change(&file, r, 0, add(path(), "private"));
    let results = std::thread::scope(|s| {
        let other = s.spawn(|| write(&linked));
        [write(&repo), other.join().unwrap()]
    });
    assert_eq!(results.iter().filter(|r| r.is_ok()).count(), 1);
    assert_eq!(
        results.iter().find_map(|r| r.as_ref().err()).unwrap(),
        "favorites_conflict"
    );
    assert_eq!(read(&file, &repo), read(&file, &linked));
    assert_eq!(read(&file, &clone)["entries"], json!([]));
}

#[test]
fn notes_limits_preferences_and_clear_preserve_sequence() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    assert_eq!(NOTE_WARNING, 14746);
    let note = "ё".repeat(8192);
    assert!(change(&file, &repo, 0, add(path(), &format!("{note}a"))).is_err());
    let saved = change(&file, &repo, 0, add(path(), &note)).unwrap();
    let entry = &saved["entries"][0];
    let edit = |version, text: &str| json!({"kind":"edit","id":entry["id"],"expectedNoteRevision":version,"note":text});
    let blank = change(&file, &repo, 1, edit(0, " \t\n")).unwrap();
    assert_eq!(blank["entries"][0]["note"], "");
    assert_eq!(blank["entries"][0]["noteRevision"], 2);
    let bytes = fs::read(&file).unwrap();
    let (unchanged, changed) = access(&file, &repo, Some(request(&repo, 2, edit(0, " "))), || Ok(())).unwrap();
    assert!(!changed);
    assert_eq!(fs::read(&file).unwrap(), bytes);
    assert_eq!(unchanged.revision, 2);
    assert_eq!(
        change(&file, &repo, 2, edit(0, "conflict")).unwrap_err(),
        "favorites_conflict"
    );
    let prefs = json!({"sort":"name","collapsed":["file"]});
    change(&file, &repo, 2, json!({"kind":"setPreferences","preferences":prefs})).unwrap();
    assert!(change(&file, &repo, 2, json!({"kind":"clear"})).is_err());
    let empty = change(&file, &repo, 3, json!({"kind":"clear"})).unwrap();
    assert_eq!(empty["revision"], 4);
    assert_eq!(empty["preferences"], prefs);
    assert_eq!(
        change(&file, &repo, 4, add(path(), " ")).unwrap()["entries"][0]["addedOrder"],
        2
    );
    assert_ne!(bytes, fs::read(&file).unwrap());
}

#[test]
fn rejected_inputs_and_closed_sessions_never_publish() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    for name in [
        "refs/tags/main",
        "refs/heads/../oops",
        "main",
        "refs/remotes/origin/lost",
    ] {
        assert!(change(&file, &repo, 0, add(branch(name), "")).is_err());
    }
    for value in [
        "/x",
        "../x",
        "x/..",
        "C:/x",
        "\\\\host\\share",
        "a\0b",
        "x//y",
        "untracked",
    ] {
        assert!(change(&file, &repo, 0, add(json!({"kind":"file","path":value}), "")).is_err());
    }
    let mut wrong = request(&repo, 0, add(path(), "secret"));
    wrong.repository_key.push('x');
    assert!(access(&file, &repo, Some(wrong), || Ok(())).is_err());
    let mut calls = 0;
    let result = access(&file, &repo, Some(request(&repo, 0, add(path(), "secret"))), || {
        calls += 1;
        if calls == 1 { Ok(()) } else { Err("closed".into()) }
    });
    assert!(result.is_err());
    assert!(!file.exists());
}

#[test]
fn relink_and_undo_keep_latest_note_and_recover_missing_ref() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    let local = branch("refs/heads/topic");
    let remote = branch("refs/remotes/origin/team");
    git(repo.workdir(), &["remote", "add", "origin", "."]);
    git(repo.workdir(), &["update-ref", "refs/remotes/origin/team", "HEAD"]);
    git(repo.workdir(), &["branch", "--track", "topic", "origin/team"]);
    let saved = change(&file, &repo, 0, add(local.clone(), "first")).unwrap();
    let entry = &saved["entries"][0];
    assert_eq!(entry["lastLinkedRef"], remote["ref"]);
    assert_eq!(
        change(&file, &repo, 0, add(remote.clone(), "")).unwrap_err(),
        "favorites_conflict"
    );
    assert!(change(&file, &repo, 1, add(remote.clone(), "")).is_err());
    git(repo.workdir(), &["branch", "-D", "topic"]);
    assert_eq!(change(&file, &repo, 1, json!({"kind":"refreshLinks"})).unwrap(), saved);
    let relink = json!({"kind":"relink","id":entry["id"],"expectedKey":local,"target":{"key":remote,"label":"team"}});
    let undo = json!({"kind":"undoRelink","id":entry["id"],"expectedKey":remote,
        "originalTarget":{"key":local,"label":"title","lastLinkedRef":remote["ref"]}});
    change(&file, &repo, 1, relink.clone()).unwrap();
    change(
        &file,
        &repo,
        2,
        json!({"kind":"edit","id":entry["id"],"expectedNoteRevision":0,"note":"latest"}),
    )
    .unwrap();
    let restored = change(&file, &repo, 3, undo.clone()).unwrap();
    let mut expected = entry.clone();
    expected["note"] = json!("latest");
    expected["noteRevision"] = json!(3);
    assert_eq!(restored["entries"][0], expected);
    change(&file, &repo, 4, relink).unwrap();
    git(repo.workdir(), &["branch", "--no-track", "topic"]);
    assert!(
        change(&file, &repo, 5, undo).unwrap()["entries"][0]
            .get("lastLinkedRef")
            .is_none()
    );
}

#[test]
fn only_undo_with_the_same_partner_can_restore_two_stars() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    let local = branch("refs/heads/main");
    let remote = branch("refs/remotes/origin/main");
    git(repo.workdir(), &["remote", "add", "origin", "."]);
    git(repo.workdir(), &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    change(&file, &repo, 0, add(local, "one")).unwrap();
    change(&file, &repo, 1, add(remote.clone(), "two")).unwrap();
    git(repo.workdir(), &["branch", "--set-upstream-to=origin/main", "main"]);
    let both = change(&file, &repo, 2, json!({"kind":"refreshLinks"})).unwrap();
    let a = &both["entries"][0];
    let b = &both["entries"][1];
    let remove = json!({"kind":"remove","id":a["id"]});
    change(&file, &repo, 3, remove.clone()).unwrap();
    let restore = json!({"kind":"restoreDraft","entry":a,"note":" \t\n"});
    assert!(change(&file, &repo, 4, restore.clone()).is_err());
    change(
        &file,
        &repo,
        4,
        json!({"kind":"edit","id":b["id"],"expectedNoteRevision":0,"note":"new"}),
    )
    .unwrap();
    let mut undo = json!({"kind":"undoRemove","entry":a,"previousPartner":{"id":b["id"],"key":remote}});
    let mut wrong = undo.clone();
    wrong["previousPartner"]["id"] = a["id"].clone();
    assert!(change(&file, &repo, 5, wrong).is_err());
    let restored = change(&file, &repo, 5, undo.clone()).unwrap();
    assert_eq!(&restored["entries"][0], a);
    assert_eq!(restored["entries"][1]["note"], "new");
    change(&file, &repo, 6, remove).unwrap();
    git(repo.workdir(), &["branch", "--track", "also", "origin/main"]);
    let independent = change(&file, &repo, 7, restore).unwrap();
    assert_eq!(independent["entries"][0]["note"], "");
    assert_eq!(independent["entries"][0]["noteRevision"], 8);
    assert!(independent["entries"][0].get("lastLinkedRef").is_none());
    undo["previousPartner"] = Value::Null;
    assert!(change(&file, &repo, 8, undo).is_err());
}

#[test]
fn shell_contract_and_two_hash_formats_in_one_file() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let contract: Value = serde_json::from_str(include_str!("../../../tests/contract.json")).unwrap();
    let fields = |value: &Value| {
        let mut keys: Vec<_> = value.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        json!(keys)
    };
    let mut repos = Vec::new();
    for hash in ["sha1", "sha256"] {
        let repo = init(&dir.path().join(hash), &[&format!("--object-format={hash}")]);
        let first = git(repo.workdir(), &["rev-parse", "HEAD"]);
        for id in [
            "0000000".to_string(),
            "0".repeat(first.len()),
            first[..first.len() - 1].into(),
            "worktree".into(),
            "8ed207f".into(),
            first[..40].to_owned(),
        ] {
            if id != first {
                assert!(change(&file, &repo, 0, add(json!({"kind":"commit","oid":id}), "")).is_err());
            }
        }
        let mut op = add(json!({"kind":"commit","oid":first}), "text");
        op["target"]["author"] = json!("Test");
        op["target"]["commitTime"] = json!(1700000000);
        let wire = serde_json::to_value(request(&repo, 0, op.clone())).unwrap();
        assert_eq!(fields(&wire), contract["FavoriteRequest"]);
        assert_eq!(wire["change"]["kind"], "add");
        let saved = change(&file, &repo, 0, op.clone()).unwrap();
        assert_eq!(fields(&saved), contract["FavoriteSnapshot"]);
        assert_eq!(saved["entries"][0]["commitTime"], 1700000000);
        let mut keys = contract["FavoriteEntry"].as_array().unwrap().clone();
        keys.retain(|name| name != "lastLinkedRef");
        assert_eq!(fields(&saved["entries"][0]), json!(keys));
        assert!(change(&file, &repo, 1, op).is_err());
        git(repo.workdir(), &["rm", "--", " Привет world.txt"]);
        git(repo.workdir(), &["commit", "-qm", "delete"]);
        assert!(change(&file, &repo, 1, add(path(), "")).is_err());
        let mut historical = add(path(), "file");
        historical["target"]["sourceOid"] = json!(first);
        let two = change(&file, &repo, 1, historical).unwrap();
        repos.push((repo, two));
    }
    for (repo, saved) in repos {
        assert_eq!(read(&file, &repo), saved);
    }
}

#[test]
fn serialized_limit_includes_escaping_other_clones_and_final_newline() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    let other = init(&dir.path().join("other"), &[]);
    change(&file, &other, 0, add(path(), "other")).unwrap();
    let saved = change(&file, &repo, 0, add(path(), "")).unwrap();
    let mut store = load(&file).unwrap();
    let size = fs::metadata(&file).unwrap().len() as usize;
    store
        .repositories
        .get_mut(&repository_key(&other).unwrap())
        .unwrap()
        .entries[0]
        .label
        .push_str(&"x".repeat(MAX_FILE - size - 2));
    fs::write(&file, serde_json::to_vec(&store).unwrap()).unwrap();
    let edit =
        |v, note: &str| json!({"kind":"edit","id":saved["entries"][0]["id"],"expectedNoteRevision":v,"note":note});
    change(&file, &repo, 1, edit(0, "\"")).unwrap();
    let bytes = fs::read(&file).unwrap();
    assert_eq!(bytes.len(), 16_777_216);
    assert_eq!(bytes.last(), Some(&b'\n'));
    assert!(change(&file, &repo, 2, edit(2, "\"x")).is_err());
    assert_eq!(fs::read(&file).unwrap(), bytes);
}

#[test]
fn rename_tracks_only_confirmed_steps_and_keeps_both_notes() {
    use oxbow_core::{Action, RemoteBranch};
    for scenario in [
        "success",
        "branch",
        "push",
        "delete",
        "rollback",
        "external",
        "collision",
        "prepare-failed",
        "prepare-and-branch-failed",
        "prepare-and-push-failed",
        "write-and-push-failed",
        "write-failed",
    ] {
        let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
        let file = dir.path().join("favorites.json");
        let repo = init(&dir.path().join("repo"), &[]);
        let root = repo.workdir();
        git(root, &["config", "user.name", "Test"]);
        git(root, &["config", "user.email", "test@example.com"]);
        git(root, &["init", "--bare", "-qb", "unused", "../remote.git"]);
        git(root, &["remote", "add", "origin", "../remote.git"]);
        git(root, &["push", "origin", "refs/heads/main:refs/heads/team"]);
        git(root, &["tag", "main"]);
        change(&file, &repo, 0, add(branch("refs/heads/main"), "local")).unwrap();
        change(&file, &repo, 1, add(branch("refs/remotes/origin/team"), "remote")).unwrap();
        git(root, &["branch", "--set-upstream-to=origin/team", "main"]);
        if scenario == "collision" {
            git(root, &["branch", "next", "refs/heads/main"]);
            change(&file, &repo, 2, add(branch("refs/heads/next"), "another")).unwrap();
            git(root, &["branch", "-D", "next"]);
        }
        if matches!(scenario, "push" | "prepare-and-push-failed" | "write-and-push-failed") {
            git(root, &["remote", "set-url", "--push", "origin", "../absent.git"]);
        }
        if scenario == "delete" {
            git(
                root,
                &["--git-dir=../remote.git", "config", "receive.denyDeletes", "true"],
            );
        }
        let action = Action::RenameBranch {
            from: "main".into(),
            to: "next".into(),
            upstream: Some(RemoteBranch {
                remote: "origin".into(),
                branch: "team".into(),
            }),
        };
        let before = read(&file, &repo);
        let repo = repo.reopen().unwrap();
        let location = if scenario.starts_with("prepare-") {
            Err("unavailable".into())
        } else {
            Ok(file.clone())
        };
        let mut rename = Rename::prepare(location, &repo, &action).unwrap();
        assert_eq!(read(&file, &repo), before);
        if matches!(scenario, "branch" | "prepare-and-branch-failed") {
            git(root, &["branch", "next", "refs/heads/main"]);
        }
        let ok = if scenario == "external" {
            git(root, &["branch", "-m", "main", "next"]);
            false
        } else {
            let result = repo.perform_with(&action, &mut |event| rename.observe(&event), &Default::default());
            assert_eq!(
                result.is_ok(),
                matches!(
                    scenario,
                    "success" | "rollback" | "collision" | "prepare-failed" | "write-failed"
                ),
                "{scenario}: {result:?}"
            );
            if scenario == "rollback" {
                git(root, &["branch", "-m", "next", "main"]);
                git(root, &["update-ref", "refs/remotes/origin/team", "HEAD"]);
                git(root, &["update-ref", "-d", "refs/remotes/origin/next"]);
            }
            result.is_ok()
        };
        let lock = file.with_extension("lock");
        if scenario.starts_with("write-") {
            fs::rename(&lock, dir.path().join("old-lock")).unwrap();
            fs::create_dir(&lock).unwrap();
        }
        let mut notices = Vec::new();
        let result = rename.finish(&repo, ok, || Ok(()), |name, payload| notices.push((name, payload)));
        if scenario.starts_with("write-") {
            fs::remove_dir(lock).unwrap();
        }
        let after = read(&file, &repo);
        let warning = matches!(
            scenario,
            "collision" | "prepare-failed" | "prepare-and-push-failed" | "write-and-push-failed" | "write-failed"
        );
        assert_eq!(
            notices,
            if warning {
                vec![("favorites-relink-required", ())]
            } else {
                vec![]
            },
            "{scenario}"
        );
        if warning
            || matches!(
                scenario,
                "branch" | "rollback" | "external" | "prepare-and-branch-failed"
            )
        {
            assert!(result.is_none());
            assert_eq!(after, before, "{scenario}");
        } else {
            result.unwrap();
            assert_eq!(after["entries"][0]["key"], branch("refs/heads/next"), "{scenario}");
            assert_eq!(
                after["entries"][1]["key"],
                branch(if ok {
                    "refs/remotes/origin/next"
                } else {
                    "refs/remotes/origin/team"
                })
            );
            for i in 0..2 {
                for field in ["id", "note", "noteRevision", "addedAt", "addedOrder"] {
                    assert_eq!(after["entries"][i][field], before["entries"][i][field]);
                }
            }
        }
    }
}

#[test]
fn restored_ref_can_share_the_same_id_on_undo_but_not_another_id() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    let root = repo.workdir();
    let old = branch("refs/heads/topic");
    let new = branch("refs/remotes/origin/team");
    git(root, &["remote", "add", "origin", "."]);
    git(root, &["update-ref", "refs/remotes/origin/team", "HEAD"]);
    git(root, &["branch", "topic"]);
    let snapshot = change(&file, &repo, 0, add(old.clone(), "private")).unwrap();
    let id = &snapshot["entries"][0]["id"];
    git(root, &["branch", "-D", "topic"]);
    change(
        &file,
        &repo,
        1,
        json!({"kind":"relink","id":id,"expectedKey":old,"target":{"key":new,"label":"team"}}),
    )
    .unwrap();
    git(root, &["branch", "--track", "topic", "origin/team"]);
    let undo = json!({"kind":"undoRelink","id":id,"expectedKey":new,"originalTarget":{"key":old,"label":"topic"}});
    let restored = change(&file, &repo, 2, undo).unwrap();
    assert_eq!(restored["entries"][0]["lastLinkedRef"], new["ref"]);
    let before = fs::read(&file).unwrap();
    git(root, &["branch", "--unset-upstream", "topic"]);
    git(root, &["symbolic-ref", "refs/heads/topic", "refs/heads/missing"]);
    assert!(change(&file, &repo, 3, json!({"kind":"refreshLinks"})).is_err());
    assert_eq!(fs::read(&file).unwrap(), before);
}

#[test]
fn empty_refresh_and_whitespace_have_no_side_effects() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    assert_eq!(
        change(&file, &repo, 0, json!({"kind":"refreshLinks"})).unwrap()["revision"],
        0
    );
    assert!(!file.with_extension("lock").exists());
    let saved = change(&file, &repo, 0, add(path(), "\u{feff}\n")).unwrap();
    assert_eq!(saved["entries"][0]["note"], "");
}

#[test]
fn duplicate_repository_and_semantic_corruption_are_not_silently_overwritten() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    change(&file, &repo, 0, add(path(), "private line")).unwrap();
    let raw = fs::read_to_string(&file).unwrap();
    let (prefix, body) = raw.split_once("\"repositories\":{").unwrap();
    let duplicate = format!(
        "{prefix}\"repositories\":{{{},{body}",
        body.strip_suffix("}}\n").unwrap()
    );
    for corrupt in [raw.replace("\"nextOrder\":2", "\"nextOrder\":1"), duplicate] {
        fs::write(&file, &corrupt).unwrap();
        let error = change(&file, &repo, 1, json!({"kind":"clear"})).unwrap_err();
        assert!(!error.contains("private line"));
        assert_eq!(fs::read_to_string(&file).unwrap(), corrupt);
    }
}

#[test]
fn unreadable_former_partner_is_not_a_confirmed_tracking_change() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    let root = repo.workdir();
    git(root, &["remote", "add", "origin", "."]);
    git(root, &["update-ref", "refs/remotes/origin/team", "HEAD"]);
    git(root, &["branch", "--set-upstream-to=origin/team", "main"]);
    let saved = change(&file, &repo, 0, add(branch("refs/heads/main"), "private")).unwrap();
    assert_eq!(saved["entries"][0]["lastLinkedRef"], "refs/remotes/origin/team");
    git(
        root,
        &[
            "symbolic-ref",
            "refs/remotes/origin/team",
            "refs/remotes/origin/missing",
        ],
    );
    let result = change(&file, &repo, 1, json!({"kind":"refreshLinks"}));
    assert!(result.is_err());
    assert_eq!(read(&file, &repo), saved);
    git(root, &["symbolic-ref", "--delete", "refs/remotes/origin/team"]);
    let gone = change(&file, &repo, 1, json!({"kind":"refreshLinks"})).unwrap();
    assert!(gone["entries"][0].get("lastLinkedRef").is_none());
    assert_eq!(gone["entries"][0]["noteRevision"], 0);
}

#[test]
fn files_from_an_unreachable_commit_require_a_saved_real_source_in_this_clone() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    let root = repo.workdir();
    let base = git(root, &["rev-parse", "HEAD"]);
    fs::write(root.join("only there"), "archived").unwrap();
    git(root, &["rm", "--", " Привет world.txt"]);
    git(root, &["add", "-A"]);
    git(root, &["commit", "-qm", "changed"]);
    let oid = git(root, &["rev-parse", "HEAD"]);
    let commit = add(json!({"kind":"commit","oid":oid}), "note");
    let saved = change(&file, &repo, 0, commit.clone()).unwrap();
    git(dir.path(), &["clone", "repo", "other"]);
    let other = Repo::open(dir.path().join("other")).unwrap();
    git(other.workdir(), &["update-ref", "-d", "refs/remotes/origin/main"]);
    for r in [&repo, &other] {
        git(r.workdir(), &["reset", "--hard", &base]);
        assert!(!r.reopen().unwrap().favorite_commit(&oid).unwrap());
    }
    let from = |source: &str, name: &str| {
        let mut op = add(json!({"kind":"file","path":name}), "");
        op["target"]["sourceOid"] = json!(source);
        op
    };
    assert!(change(&file, &other, 0, commit).is_err());
    assert!(change(&file, &other, 0, from(&oid, "only there")).is_err());
    assert!(change(&file, &repo, 1, from(&oid[..7], "only there")).is_err());
    assert!(change(&file, &repo, 1, from(&oid, "absent")).is_err());
    let original = fs::read_to_string(&file).unwrap();
    for invalid in ["1".repeat(oid.len()), git(root, &["rev-parse", "HEAD^{tree}"])] {
        fs::write(&file, original.replace(&oid, &invalid)).unwrap();
        assert!(change(&file, &repo, 1, from(&invalid, " Привет world.txt")).is_err());
    }
    fs::write(&file, original).unwrap();
    change(&file, &repo, 1, from(&oid, "only there")).unwrap();
    change(&file, &repo, 2, from(&oid, " Привет world.txt")).unwrap();
    assert_eq!(read(&file, &repo)["entries"][0], saved["entries"][0]);
}

#[test]
fn rewritten_commits_keep_their_saved_id_oid_and_note() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-rewrite-").unwrap();
    let file = dir.path().join("favorites.json");
    let path = dir.path().join("repo");
    let repo = init(&path, &[]);
    git(&path, &["switch", "-qc", "topic"]);
    fs::write(path.join("topic"), "change").unwrap();
    git(&path, &["add", "topic"]);
    git(&path, &["commit", "-qm", "original"]);
    let save = |revision| {
        let oid = git(&path, &["rev-parse", "HEAD"]);
        change(&file, &repo, revision, add(json!({"kind":"commit","oid":oid}), "mine")).unwrap()
    };
    let original = save(0);
    git(&path, &["commit", "--amend", "-qm", "amended"]);
    assert_eq!(read(&file, &repo), original);
    let amended = save(1);
    git(&path, &["switch", "-q", "main"]);
    git(&path, &["commit", "--allow-empty", "-qm", "base"]);
    git(&path, &["rebase", "main", "topic"]);
    assert_eq!(read(&file, &repo), amended);
    let rebased = save(2);
    git(&path, &["switch", "-q", "main"]);
    git(&path, &["merge", "--squash", "topic"]);
    git(&path, &["commit", "-qm", "squashed"]);
    git(&path, &["branch", "-D", "topic"]);
    let fresh = repo.reopen().unwrap();
    assert_eq!(read(&file, &fresh), rebased);
    let keys: Vec<Key> = rebased["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| serde_json::from_value(entry["key"].clone()).unwrap())
        .collect();
    let facts = fresh
        .favorite_facts(&keys, fresh.head().unwrap().commit.as_deref(), false, None)
        .unwrap();
    assert_eq!(facts.len(), 3);
    for (fact, key) in facts.iter().zip(keys) {
        assert_eq!(fact.key, key);
        assert_eq!(fact.status, oxbow_core::FavoriteStatus::OutsideHistory);
    }
    assert_eq!(read(&file, &fresh), rebased);
}

#[test]
fn restored_draft_and_edits_after_an_old_undo_never_reuse_note_versions() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    let first = change(&file, &repo, 0, add(path(), "base")).unwrap();
    let entry = &first["entries"][0];
    let edit = json!({"kind":"edit","id":entry["id"],"expectedNoteRevision":0,"note":"B"});
    let remove = json!({"kind":"remove","id":entry["id"]});
    let second = change(&file, &repo, 1, edit.clone()).unwrap();
    change(&file, &repo, 2, remove.clone()).unwrap();
    let restore = json!({"kind":"restoreDraft","entry":entry,"note":"A"});
    let third = change(&file, &repo, 3, restore).unwrap();
    let version = |s: &Value| s["entries"][0]["noteRevision"].as_u64().unwrap();
    assert!(version(&third) > version(&second));
    change(&file, &repo, 4, remove).unwrap();
    let undo = json!({"kind":"undoRemove","entry":entry,"previousPartner":null});
    change(&file, &repo, 5, undo).unwrap();
    let edited = change(&file, &repo, 6, edit).unwrap();
    assert!(version(&edited) > version(&third));
}

#[test]
fn writes_from_an_inherited_star_recheck_the_pair_before_mutating() {
    let dir = oxbow_core::cli::private_temp_folder("favorites-").unwrap();
    let file = dir.path().join("favorites.json");
    let repo = init(&dir.path().join("repo"), &[]);
    let root = repo.workdir();
    git(root, &["remote", "add", "origin", "."]);
    git(root, &["update-ref", "refs/remotes/origin/main", "HEAD"]);
    git(root, &["branch", "--set-upstream-to=origin/main", "main"]);
    let local = "refs/heads/main";
    let remote = "refs/remotes/origin/main";
    for (saved, via) in [(remote, local), (local, remote)] {
        let revision = read(&file, &repo)["revision"].as_u64().unwrap();
        let data = change(&file, &repo, revision, add(branch(saved), "important")).unwrap();
        let id = &data["entries"][0]["id"];
        let remove = json!({"kind":"remove","id":id,"viaRef":via});
        let edit = json!({"kind":"edit","id":id,"viaRef":via,"note":"oops","expectedNoteRevision":0});
        git(root, &["branch", "--track", "second", "origin/main"]);
        for op in [edit, remove.clone()] {
            assert_eq!(change(&file, &repo, revision + 1, op).unwrap_err(), CONFLICT);
            assert_eq!(read(&file, &repo), data);
        }
        git(root, &["branch", "-D", "second"]);
        change(&file, &repo, revision + 1, remove).unwrap();
    }
}
