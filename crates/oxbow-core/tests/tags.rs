mod support;

use oxbow_core::{Action, HistoryOptions, Repo};
use support::Fixture;

#[test]
fn remote_tags_compare_objects_and_keep_the_peeled_commit() {
    let mut server = Fixture::new();
    server.git(&["config", "receive.denyCurrentBranch", "updateInstead"]);
    let mut client = Fixture::new();
    let commit = client.commit("file", "first\n", "First");
    client.git(&["remote", "add", "origin", server.path().to_str().unwrap()]);
    client.git(&["push", "origin", "main"]);
    client.git(&["tag", "-am", "Local message", "v1"]);
    client.git(&["tag", "v2"]);
    let same = client.git(&["rev-parse", "refs/tags/v2"]);
    server.git(&["tag", "-am", "Remote message", "v1"]);
    server.git(&["tag", "v2", &same]);
    client.git(&["tag", "local"]);
    let local_id = client.git(&["rev-parse", "refs/tags/v1"]);
    let remote_id = server.git(&["rev-parse", "refs/tags/v1"]);

    client.write(".git/OXBOW_REMOTE_TAGS", "origin\nv1\nv2\n");
    let repo = Repo::open(client.path()).unwrap();
    let history = || serde_json::to_value(repo.history(&HistoryOptions::default()).unwrap()).unwrap();
    let old = history();
    assert_eq!(old["localTags"], serde_json::json!(["local"]));
    assert_eq!(old["tagComparison"]["unknown"], serde_json::json!(["v1", "v2"]));
    assert!(old["tagComparison"]["differences"].as_array().unwrap().is_empty());

    assert!(repo.refresh_remote_tags("origin").unwrap());
    let fresh = history();
    let difference = &fresh["tagComparison"]["differences"][0];
    assert_eq!(difference["name"], "v1");
    assert_eq!(difference["localId"], local_id);
    assert_eq!(difference["remoteId"], remote_id);
    assert_eq!(fresh["tagComparison"]["differences"].as_array().unwrap().len(), 1);
    assert!(
        fresh["refs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["name"] == "v1" && r["target"] == commit)
    );

    let missing = server.path().with_file_name("missing");
    std::fs::rename(server.path(), &missing).unwrap();
    assert!(repo.refresh_remote_tags("origin").is_err());
    let stale = history();
    assert_eq!(stale["tagComparison"]["stale"], true);
    assert_eq!(stale["tagComparison"]["differences"][0], *difference);
    std::fs::rename(missing, server.path()).unwrap();

    let new_server = Fixture::new();
    client.git(&["remote", "set-url", "origin", new_server.path().to_str().unwrap()]);
    let changed = serde_json::to_value(repo.reopen().unwrap().history(&HistoryOptions::default()).unwrap()).unwrap();
    assert!(changed["tagComparison"]["differences"].as_array().unwrap().is_empty());
    assert_eq!(
        changed["tagComparison"]["unknown"],
        serde_json::json!(["local", "v1", "v2"])
    );
}

#[test]
fn replacing_a_tag_detects_moved_refs_and_can_be_undone() {
    let mut server = Fixture::new();
    server.git(&["config", "receive.denyCurrentBranch", "updateInstead"]);
    let mut client = Fixture::new();
    client.commit("file", "first\n", "First");
    client.git(&["remote", "add", "origin", server.path().to_str().unwrap()]);
    client.git(&["push", "origin", "main"]);
    client.git(&["tag", "-am", "One", "v1"]);
    server.git(&["tag", "-am", "Two", "v1"]);
    client.write(".git/FETCH_HEAD", "unchanged\n");
    let repo = Repo::open(client.path()).unwrap();
    let preview = || {
        repo.refresh_remote_tags("origin").unwrap();
        let history = serde_json::to_value(repo.history(&HistoryOptions::default()).unwrap()).unwrap();
        let comparison = &history["tagComparison"];
        let difference = &comparison["differences"][0];
        serde_json::from_value::<Action>(serde_json::json!({
            "kind": "useRemoteTag", "name": "v1", "remote": "origin",
            "target": comparison["target"], "localId": difference["localId"], "remoteId": difference["remoteId"],
            "temporary": "fc98575a-03db-4308-bc21-e091a833681b",
        }))
        .unwrap()
    };
    let stale = preview();
    client.git(&["tag", "-fam", "Three", "v1"]);
    server.git(&["tag", "-fam", "Four", "v1"]);
    assert!(matches!(repo.perform(&stale), Err(oxbow_core::Error::Changed(_))));
    assert!(repo.operation_log().unwrap().is_empty());

    let stale = preview();
    server.git(&["tag", "-fam", "Five", "v1"]);
    assert!(matches!(repo.perform(&stale), Err(oxbow_core::Error::Changed(_))));
    assert!(repo.operation_log().unwrap().is_empty());

    let remote_commit = server.commit("file", "second\n", "Second");
    server.git(&["tag", "-f", "v1", &remote_commit]);
    let preview_with_occupied_ref = preview();
    let Action::UseRemoteTag { temporary, .. } = &preview_with_occupied_ref else {
        unreachable!()
    };
    let temporary = format!("refs/oxbow/tag-fetch/{temporary}");
    let other = "refs/heads/leave-alone";
    let head = client.git(&["rev-parse", "HEAD"]);
    client.git(&["update-ref", other, &head]);
    client.git(&["symbolic-ref", &temporary, other]);
    let prior = client.git(&["rev-parse", "refs/tags/v1"]);
    let mut ran = Vec::new();
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let collision = repo.perform_with(&preview_with_occupied_ref, &mut |event| ran.push(event), &cancel);
    assert!(collision.is_err(), "the symbolic temporary ref must block the fetch");
    assert!(ran.is_empty(), "{ran:?}");
    assert_eq!(client.git(&["rev-parse", "HEAD"]), head);
    assert_eq!(client.git(&["rev-parse", other]), head);
    assert_eq!(client.git(&["symbolic-ref", &temporary]), other);
    assert_eq!(client.git(&["rev-parse", "refs/tags/v1"]), prior);
    assert_eq!(
        std::fs::read_to_string(client.path().join(".git/FETCH_HEAD")).unwrap(),
        "unchanged\n"
    );
    assert!(repo.operation_log().unwrap().is_empty());
    client.git(&["symbolic-ref", "--delete", &temporary]);
    #[cfg(unix)]
    {
        let key = server.path().parent().unwrap().join("tag-signing");
        let generated = std::process::Command::new("ssh-keygen")
            .args(["-q", "-t", "ed25519", "-N", "", "-f"])
            .arg(&key)
            .status()
            .unwrap();
        assert!(generated.success());
        server.git(&[
            "-c",
            "gpg.format=ssh",
            "-c",
            &format!("user.signingkey={}", key.display()),
            "tag",
            "-fsm",
            "Five",
            "v1",
        ]);
    }
    #[cfg(not(unix))]
    server.git(&["tag", "-fam", "Five", "v1"]);

    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let paused = preview();
    let result = repo.perform_with(
        &paused,
        &mut |event| {
            if matches!(event, oxbow_core::ActionEvent::Line(line) if line.text.contains("refs/oxbow/tag-fetch/")) {
                stop.store(true, std::sync::atomic::Ordering::Relaxed);
            }
        },
        &stop,
    );
    assert!(matches!(result, Err(oxbow_core::Error::Cancelled)));
    assert!(client.git(&["for-each-ref", "refs/oxbow/tag-fetch"]).is_empty());
    assert_eq!(client.git(&["rev-parse", "refs/tags/v1"]), prior);
    assert!(repo.operation_log().unwrap().is_empty());

    let prior = client.git(&["rev-parse", "refs/tags/v1"]);
    let expected = server.git(&["rev-parse", "refs/tags/v1"]);
    repo.perform(&preview()).unwrap();
    assert_eq!(client.git(&["rev-parse", "refs/tags/v1"]), expected);
    let remote_tag = server.git(&["cat-file", "tag", "refs/tags/v1"]);
    assert_eq!(client.git(&["cat-file", "tag", "refs/tags/v1"]), remote_tag);
    #[cfg(unix)]
    assert!(remote_tag.contains("-----BEGIN SSH SIGNATURE-----"));
    assert_eq!(
        std::fs::read_to_string(client.path().join(".git/FETCH_HEAD")).unwrap(),
        "unchanged\n"
    );
    assert!(client.git(&["for-each-ref", "refs/oxbow/tag-fetch"]).is_empty());
    let log = repo.operation_log().unwrap();
    assert_eq!(log.len(), 1);
    repo.perform(&Action::Restore {
        id: log[0].id.clone(),
        after: false,
    })
    .unwrap();
    assert_eq!(client.git(&["rev-parse", "refs/tags/v1"]), prior);
}
