//! The JSON the app reads, by its shape: for each type, the fields a value of it has, taken from
//! a real repository. They are kept in app/tests/contract.json, which app/tests/contract.test.ts
//! checks against lib/types.ts. After a change of one of these types, write them again:
//! `OXBOW_CONTRACT=write cargo test -p oxbow-core --test contract`.

mod support;

use std::collections::BTreeMap;

use oxbow_core::repofiles::RepoFileKind;
use oxbow_core::{Action, HistoryOptions, LocalHistory, Repo, Side};
use serde_json::Value;
use support::{Fixture, server};

/// The fields of `value`, an object, sorted.
fn fields(value: &Value) -> Vec<String> {
    let mut keys: Vec<String> = value.as_object().expect("an object").keys().cloned().collect();
    keys.sort();
    keys
}

fn json(value: impl serde::Serialize) -> Value {
    serde_json::to_value(value).unwrap()
}

/// `value` at `pointer` (`/rows/0`), which must be there.
fn at<'v>(value: &'v Value, pointer: &str) -> &'v Value {
    value.pointer(pointer).unwrap_or_else(|| panic!("nothing at {pointer}"))
}

fn shapes() -> BTreeMap<&'static str, Vec<String>> {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "one\ntwo\n", "First");
    fx.commit("a.txt", "one\ntwo\nthree\n", "Second");
    fx.git(&["tag", "v1"]);
    fx.write("a.txt", "one\n2\nthree\n");
    fx.git(&["stash", "-q"]);
    fx.write("a.txt", "one\ntwo\nthree\nfour\n");
    fx.write(".gitignore", "*.log\n./build\n");
    let repo = Repo::open(fx.path()).unwrap();
    repo.perform(&Action::Stage {
        paths: vec![".gitignore".into()],
    })
    .unwrap();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap();
    LocalHistory::open(&repo).keep(&repo, &["a.txt".into()], now.as_millis() as u64);

    let history = json(repo.history(&HistoryOptions::default()).unwrap());
    let tree = json(repo.working_tree().unwrap());
    let diff = json(repo.working_diff("a.txt", Side::Unstaged, false).unwrap());
    let head = repo.head().unwrap().commit.unwrap();
    let key = oxbow_core::FavoriteKey::Commit { oid: head.clone() };
    let facts = json(repo.favorite_facts(&[key], Some(&head), false, Some(&head)).unwrap());
    let recent = json(repo.favorite_branch_walk(&head).unwrap().page(&head, None, 1).unwrap());
    fx.git(&["branch", "has-file", "HEAD~1"]);
    let alternative = json(repo.favorite_file_branch("a.txt").unwrap());
    let candidates = json(repo.compare_candidates(&head).unwrap());
    let working = json(
        repo.compare_working_tree(&head, oxbow_core::WorkingScope::StagedOnly)
            .unwrap(),
    );
    let detail = json(repo.commit_detail(&head).unwrap());
    let files = json(repo.repo_files(false).unwrap());
    let check = json(
        repo.check_repo_file(RepoFileKind::Gitignore, false, "*.log\n./build\n", true)
            .unwrap(),
    );
    let file_history = json(repo.file_history("a.txt", None).unwrap());
    let blame = json(repo.blame("a.txt", "HEAD").unwrap());
    let operations = json(repo.operation_log().unwrap());
    let versions = json(repo.local_history_all().unwrap());
    let github = oxbow_core::pulls::GitHubRepo {
        owner: "acme".into(),
        name: "api".into(),
        remote: "origin".into(),
    };
    let address = server(vec![
        (
            "/repos/acme/api/pulls/1",
            r#"{"number":1,"base":{"ref":"main","sha":"base"}}"#,
        ),
        ("/repos/acme/api", "{}"),
    ]);
    let pull = json(
        oxbow_core::github::Client::new(&address, &address)
            .with_token("test")
            .pull_request(&github, 1)
            .unwrap(),
    );
    let review_fetch = json(oxbow_core::review::ReviewFetch {
        tips: Some(oxbow_core::review::ReviewTips {
            base: head.clone(),
            head,
        }),
        stale: None,
    });

    let command = json(oxbow_core::user_commands::UserCommand {
        id: "tests".into(),
        name: "Tests".into(),
        script: "cargo test".into(),
        repository: String::new(),
    });
    // A real conflicted index and working result exercise the handoff to the editor.
    fx.git(&["add", "-A"]);
    fx.git(&["commit", "-qm", "Save changes"]);
    fx.git(&["switch", "-qc", "conflict"]);
    fx.commit("a.txt", "incoming\n", "Incoming");
    fx.git(&["switch", "-q", "main"]);
    fx.commit("a.txt", "ours\n", "Ours");
    let _ = std::process::Command::new("git")
        .args(["merge", "conflict"])
        .current_dir(fx.path())
        .output()
        .unwrap();
    let conflict = json(repo.conflict_file("a.txt").unwrap());
    assert_eq!(
        json(Action::ResolveWorking {
            path: "a.bin".into(),
            stages: "version".into()
        }),
        serde_json::json!({ "kind": "resolveWorking", "path": "a.bin", "stages": "version" })
    );
    assert_eq!(
        json(oxbow_core::NotKept::ConflictState),
        serde_json::json!({ "kind": "conflictState" })
    );
    let expect = repo.fix_state().unwrap().expect;
    fx.write("demo.env", concat!("DB_PASS", "WORD=syntheticHidden345\n"));
    fx.git(&["add", "demo.env"]);
    let action: Action =
        serde_json::from_value(serde_json::json!({"kind":"commit", "message":"Example", "amend":false})).unwrap();
    let error = repo.perform(&action).unwrap_err();
    let failure = json(repo.explain_failure(&action, &error));
    fx.write(".git/SQUASH_MSG", "Example\n");
    let operation = repo.operation().unwrap().unwrap();
    let pattern = oxbow_core::secrets::PatternProblem {
        index: 0,
        reason: oxbow_core::secrets::PatternIssue::Invalid,
    };
    BTreeMap::from([
        ("Failure", fields(&failure)),
        ("SecretFinding", fields(at(&failure, "/secrets/0"))),
        ("FixExpect", fields(&json(expect))),
        ("Operation", fields(&json(operation))),
        ("SecretPatternProblem", fields(&json(pattern))),
        ("ConflictFile", fields(&conflict)),
        ("Trees", fields(at(&operations, "/0/before"))),
        ("UserCommand", fields(&command)),
        ("PullRequest", fields(&pull)),
        ("ReviewFetch", fields(&review_fetch)),
        ("ReviewTips", fields(at(&review_fetch, "/tips"))),
        (
            "LoadIssue",
            fields(&json(oxbow_core::pulls::LoadIssue {
                section: "Threads".into(),
                state: "partial".into(),
                message: "Continue on GitHub".into(),
            })),
        ),
        (
            "PullList",
            fields(&json(oxbow_core::pulls::PullList {
                items: Vec::new(),
                issues: Vec::new(),
            })),
        ),
        (
            "ReviewPlace",
            fields(&json(oxbow_core::review::Reviewed::github(&github))),
        ),
        (
            "ReviewDraftState",
            fields(&json(
                repo.review_draft_state(&oxbow_core::review::Reviewed::github(&github), 1)
                    .unwrap(),
            )),
        ),
        (
            "RepoOverview",
            fields(&json(
                oxbow_core::overview::read(fx.path(), &std::sync::atomic::AtomicBool::new(false)).unwrap(),
            )),
        ),
        ("History", fields(&history)),
        ("HeadInfo", fields(at(&history, "/head"))),
        ("WireHistoryRow", fields(at(&history, "/rows/0"))),
        ("WireRowLayout", fields(at(&history, "/rows/0/graph"))),
        ("RefInfo", fields(at(&history, "/refs/0"))),
        ("StashInfo", fields(at(&history, "/stashes/0"))),
        ("WorkingTree", fields(&tree)),
        ("FileChange", fields(at(&tree, "/unstaged/0"))),
        ("FileDiff", fields(&diff)),
        ("Hunk", fields(at(&diff, "/hunks/0"))),
        ("DiffLine", fields(at(&diff, "/hunks/0/lines/0"))),
        ("CommitDetail", fields(&detail)),
        ("Person", fields(at(&detail, "/author"))),
        ("RepoFile", fields(at(&files, "/0"))),
        ("FileCheck", fields(&check)),
        ("FileProblem", fields(at(&check, "/problems/0"))),
        ("LineNote", fields(at(&check, "/notes/0"))),
        ("CompareCandidate", fields(at(&candidates, "/0"))),
        ("WorkingComparison", fields(&working)),
        ("FavoriteFact", fields(at(&facts, "/0"))),
        ("FavoritePage", fields(&recent)),
        ("FavoriteCursor", fields(at(&recent, "/next"))),
        ("FavoriteFileBranch", fields(&alternative)),
        // These envelopes belong to the shell. Its tests verify their keys against this fixture.
        (
            "FavoriteSnapshot",
            ["entries", "preferences", "repositoryKey", "revision"]
                .map(String::from)
                .to_vec(),
        ),
        (
            "FavoriteRequest",
            ["change", "expectedRevision", "repositoryKey"]
                .map(String::from)
                .to_vec(),
        ),
        (
            "FavoriteEntry",
            [
                "addedAt",
                "addedOrder",
                "author",
                "commitTime",
                "id",
                "key",
                "label",
                "lastLinkedRef",
                "note",
                "noteRevision",
            ]
            .map(String::from)
            .to_vec(),
        ),
        ("ComparisonHistory", vec!["items".into(), "revision".into()]),
        (
            "CompareCandidatesPage",
            ["directId", "items", "next", "searchId", "selected", "total"]
                .map(String::from)
                .to_vec(),
        ),
        ("FileHistory", fields(&file_history)),
        ("FileCommit", fields(at(&file_history, "/commits/0"))),
        ("Blame", fields(&blame)),
        ("BlameCommit", fields(at(&blame, "/commits/0"))),
        ("OpEntry", fields(at(&operations, "/0"))),
        ("LocalVersion", fields(at(&versions, "/0"))),
    ])
}

#[test]
fn the_shapes_the_app_reads_are_the_ones_kept_for_it() {
    let file = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../app/tests/contract.json");
    let now = serde_json::to_string_pretty(&shapes()).unwrap() + "\n";
    if std::env::var("OXBOW_CONTRACT").as_deref() == Ok("write") {
        std::fs::write(&file, &now).unwrap();
        return;
    }
    let kept = std::fs::read_to_string(&file).unwrap_or_default();
    assert!(
        kept == now,
        "app/tests/contract.json is not what the types serialize now; check lib/types.ts, then \
         OXBOW_CONTRACT=write cargo test -p oxbow-core --test contract\n{now}"
    );
}
