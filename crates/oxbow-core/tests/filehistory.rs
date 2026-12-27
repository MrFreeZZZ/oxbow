mod support;

use std::sync::atomic::AtomicBool;

use oxbow_core::{BlameOptions, DiffContext, DiffOptions, Error, FileStatus, Repo, Source};
use support::Fixture;

#[test]
fn file_versions_compare_git_paths_in_the_order_selected() {
    let mut fx = Fixture::new();
    let first = fx.commit("old/a.txt", "before\n", "Add old/a.txt");
    fx.git(&["mv", "old/a.txt", "a.txt"]);
    fx.git(&["commit", "-m", "Rename a.txt"]);
    let moved = fx.git(&["rev-parse", "HEAD"]);
    let edited = fx.commit("a.txt", "after\n", "Edit a.txt");
    fx.git(&["rm", "a.txt"]);
    fx.git(&["commit", "-m", "Remove a.txt"]);
    let deleted = fx.git(&["rev-parse", "HEAD"]);
    fx.write("a.txt", "working copy\n");
    let index = std::fs::read(fx.path().join(".git/index")).unwrap();
    let repo = Repo::open(fx.path()).unwrap();
    let compare = |left, right| {
        repo.file_version_diff(left, right, DiffContext::Compact, &AtomicBool::new(false))
            .unwrap()
    };
    let before = (first.as_str(), "old/a.txt");
    let after = (edited.as_str(), "a.txt");
    let removed = (deleted.as_str(), "a.txt");
    let forward = compare(before, after);
    assert_eq!(forward.file.path, after.1);
    assert_eq!(forward.file.old_path.as_deref(), Some(before.1));
    assert_eq!((forward.file.additions, forward.file.deletions), (1, 1));
    assert_eq!(
        forward.old,
        Some(Source::Blob {
            id: fx.git(&["rev-parse", &format!("{first}:old/a.txt")])
        })
    );
    assert_eq!(
        forward.new,
        Some(Source::Blob {
            id: fx.git(&["rev-parse", &format!("{edited}:a.txt")])
        })
    );

    let reverse = compare(after, before);
    assert_eq!(reverse.file.path, before.1);
    assert_eq!(reverse.file.old_path.as_deref(), Some(after.1));
    assert_eq!(reverse.old, forward.new);
    assert_eq!(reverse.new, forward.old);
    assert_eq!(reverse.hunks[0].lines[0].text, "after");
    assert_eq!(reverse.hunks[0].lines[1].text, "before");
    assert_eq!(compare(after, removed).file.status, FileStatus::Deleted);
    assert_eq!(compare(after, removed).new, None);
    assert_eq!(compare(removed, after).file.status, FileStatus::Added);
    assert_eq!(compare(removed, after).old, None);
    let same = compare(before, (moved.as_str(), "a.txt"));
    assert_eq!(same.old, same.new);
    assert!(same.hunks.is_empty());
    assert_eq!(std::fs::read(fx.path().join(".git/index")).unwrap(), index);
    assert_eq!(
        std::fs::read_to_string(fx.path().join("a.txt")).unwrap(),
        "working copy\n"
    );
}

#[test]
fn file_versions_keep_diff_limits_and_distinguish_missing_objects() {
    let mut fx = Fixture::new();
    let first = fx.commit("data", "one\0two", "Add binary");
    let second = fx.commit("data", "three\0four", "Edit binary");
    let small = fx.commit("text", "one\n", "Add text");
    let big = fx.commit("text", &"other\n".repeat(6_000), "Edit text");
    let mut repo = Repo::open(fx.path()).unwrap();
    let off = AtomicBool::new(false);
    let left = (small.as_str(), "text");
    let right = (big.as_str(), "text");
    let binary = repo
        .file_version_diff((&first, "data"), (&second, "data"), DiffContext::Compact, &off)
        .unwrap();
    assert!(binary.file.binary && binary.hunks.is_empty());
    assert!(binary.old.is_some() && binary.new.is_some());
    let limited = repo.file_version_diff(left, right, DiffContext::Compact, &off).unwrap();
    assert!(limited.limited && limited.hunks.is_empty());
    assert_eq!(limited.file.additions, 6_000);
    repo.set_diff_options(DiffOptions {
        max_lines: 0,
        ..DiffOptions::default()
    });
    let full = repo
        .file_version_diff(left, right, DiffContext::WholeFile, &off)
        .unwrap();
    assert_eq!(full.hunks[0].lines.len(), 6_001);
    assert!(matches!(
        repo.file_version_diff(left, right, DiffContext::Compact, &AtomicBool::new(true)),
        Err(Error::Cancelled)
    ));

    let missing_commit = "0".repeat(40);
    assert!(matches!(
        repo.file_version_diff((&missing_commit, "text"), right, DiffContext::Compact, &off),
        Err(Error::UnknownCommit(_))
    ));
    let blob = fx.git(&["rev-parse", &format!("{small}:text")]);
    std::fs::remove_file(fx.path().join(".git/objects").join(&blob[..2]).join(&blob[2..])).unwrap();
    let reopened = Repo::open(fx.path()).unwrap();
    assert!(
        reopened
            .file_version_diff(left, right, DiffContext::Compact, &off)
            .is_err()
    );
}

#[test]
fn history_follows_renames_and_blame_names_each_line() {
    let mut fx = Fixture::new();
    let first = fx.commit("src/settings.rs", "one\ntwo\nthree\n", "Add settings");
    fx.git(&["mv", "src/settings.rs", "src/config.rs"]);
    let renamed = fx.commit("src/config.rs", "one\ntwo\nthree\n", "Rename settings to config");
    let edit = fx.commit("src/config.rs", "one\n2\nthree\nfour\n", "Edit config");
    fx.git(&["switch", "-q", "-c", "topic", &renamed]);
    let side = fx.commit("src/config.rs", "zero\none\ntwo\nthree\n", "Side change");
    fx.git(&["switch", "-q", "main"]);

    let repo = Repo::open(fx.path()).unwrap();
    let h = repo.file_history("src/config.rs", None).unwrap();
    let ids: Vec<_> = h.commits.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, [edit.as_str(), renamed.as_str(), first.as_str()]);
    assert_eq!((h.commits[0].additions, h.commits[0].deletions), (2, 1));
    assert_eq!(h.commits[1].status, FileStatus::Renamed);
    assert_eq!(h.commits[1].old_path.as_deref(), Some("src/settings.rs"));
    assert_eq!(h.commits[2].path, "src/settings.rs");
    assert_eq!(
        h.elsewhere.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
        [side.as_str()]
    );

    let blame = repo.blame("src/config.rs", "HEAD").unwrap();
    let owners: Vec<_> = blame
        .lines
        .iter()
        .map(|l| (blame.commits[l.commit].id.as_str(), l.text.as_str()))
        .collect();
    assert_eq!(
        owners,
        [
            (first.as_str(), "one"),
            (edit.as_str(), "2"),
            (first.as_str(), "three"),
            (edit.as_str(), "four")
        ]
    );
    assert_eq!(
        blame.commits.iter().find(|c| c.id == first).unwrap().path,
        "src/settings.rs"
    );

    // Blame Before: at the parent of the edit, every line is older.
    let before = repo.blame("src/config.rs", &renamed).unwrap();
    assert!(before.lines.iter().all(|l| before.commits[l.commit].id == first));

    assert_eq!(
        repo.line_history("src/config.rs", 2, "HEAD").unwrap(),
        [edit.clone(), first.clone()]
    );

    // Quick Open lists HEAD's files.
    assert_eq!(repo.files().unwrap(), ["src/config.rs"]);

    // Find in file: the commits that added or removed a text, here and on other branches.
    assert_eq!(
        repo.file_pickaxe("src/config.rs", "TWO", false, "HEAD").unwrap(),
        [edit.clone(), first.clone()]
    );
    assert!(
        repo.file_pickaxe("src/config.rs", "TWO", true, "HEAD")
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        repo.file_pickaxe("src/config.rs", "zero", true, "HEAD").unwrap(),
        std::slice::from_ref(&side)
    );
}

#[test]
#[cfg(unix)]
fn line_history_treats_a_leading_colon_as_part_of_the_path() {
    let mut fx = Fixture::new();
    let id = fx.commit(":leading", "one\n", "Add it");
    let repo = Repo::open(fx.path()).unwrap();
    assert_eq!(repo.line_history(":leading", 1, "HEAD").unwrap(), [id]);
}

#[test]
fn a_huge_blame_stops_at_its_last_whole_line_and_reads_stop() {
    let mut fx = Fixture::new();
    // About 12 MiB of porcelain: more than blame reads.
    let text: String = (0..150_000)
        .map(|i| format!("line {i:06} of a file far too long to blame\n"))
        .collect();
    fx.commit("big.txt", &text, "Big");
    let repo = Repo::open(fx.path()).unwrap();
    let blame = repo.blame("big.txt", "HEAD").unwrap();
    assert!(blame.cut);
    assert!(blame.lines.len() > 1000 && blame.lines.len() < 150_000);
    for (i, line) in blame.lines.iter().enumerate() {
        assert_eq!(line.text, format!("line {i:06} of a file far too long to blame"));
    }

    let stop = AtomicBool::new(true);
    assert!(matches!(
        repo.blame_with("big.txt", "HEAD", &Default::default(), &stop),
        Err(oxbow_core::Error::Cancelled)
    ));
    assert!(matches!(
        repo.file_history_with("big.txt", None, &stop),
        Err(oxbow_core::Error::Cancelled)
    ));
    assert!(matches!(
        repo.line_history_with("big.txt", 1, "HEAD", &stop),
        Err(oxbow_core::Error::Cancelled)
    ));
    assert!(matches!(
        repo.file_pickaxe_with("big.txt", "line", true, "HEAD", &stop),
        Err(oxbow_core::Error::Cancelled)
    ));
}

#[cfg(unix)]
#[test]
fn names_git_quotes_come_back_as_they_are() {
    let mut fx = Fixture::new();
    let tab = "tab\tname \"x\" \\ é.txt";
    let first = fx.commit(tab, "one\n", "Add it");
    fx.git(&["mv", tab, "new\tname.txt"]);
    let renamed = fx.commit("new\tname.txt", "one\ntwo\n", "Rename it");

    let repo = Repo::open(fx.path()).unwrap();
    let h = repo.file_history("new\tname.txt", None).unwrap();
    let ids: Vec<_> = h.commits.iter().map(|c| c.id.as_str()).collect();
    assert_eq!(ids, [renamed.as_str(), first.as_str()]);
    assert_eq!(h.commits[0].path, "new\tname.txt");
    assert_eq!(h.commits[0].old_path.as_deref(), Some(tab));
    assert_eq!(h.commits[1].path, tab);

    let blame = repo.blame("new\tname.txt", "HEAD").unwrap();
    let paths: Vec<_> = blame
        .lines
        .iter()
        .map(|l| blame.commits[l.commit].path.as_str())
        .collect();
    assert_eq!(paths, [tab, "new\tname.txt"]);
}

/// Who blame names for each line of `f.txt` at HEAD, as commit ids.
fn owners(blame: &oxbow_core::Blame) -> Vec<String> {
    blame.lines.iter().map(|l| blame.commits[l.commit].id.clone()).collect()
}

#[test]
fn blame_can_look_past_whitespace_and_the_commits_of_git_blame_ignore_revs() {
    let mut fx = Fixture::new();
    let first = fx.commit("f.txt", "fn a() {\nreturn 1;\n}\n", "Write a");
    let indent = fx.commit("f.txt", "fn a() {\n    return 1;\n}\n", "Indent");
    let format = fx.commit("f.txt", "fn a()\n{\n    return 1;\n}\n", "Reformat");
    let repo = Repo::open(fx.path()).unwrap();
    let stop = AtomicBool::new(false);

    let plain = repo.blame("f.txt", "HEAD").unwrap();
    assert_eq!(owners(&plain), [&format, &format, &indent, &first].map(String::clone));
    assert_eq!(plain.ignore_revs, None);
    assert!(plain.command.starts_with("git blame "), "{}", plain.command);

    // -w: the indented line keeps the commit that wrote it.
    let options = BlameOptions {
        ignore_whitespace: true,
        ignore_revs: true,
    };
    let blame = repo.blame_with("f.txt", "HEAD", &options, &stop).unwrap();
    assert_eq!(blame.lines[2].text, "    return 1;");
    assert_eq!(owners(&blame)[2], first);
    assert!(blame.command.starts_with("git blame -w "), "{}", blame.command);

    // The reformat listed as a commit to skip: its lines go to the commits before it.
    fx.write(".git-blame-ignore-revs", &format!("# Reformat\n{format}\n\n"));
    let blame = repo.blame_with("f.txt", "HEAD", &options, &stop).unwrap();
    assert!(!owners(&blame).contains(&format), "{:?}", owners(&blame));
    let found = blame.ignore_revs.clone().unwrap();
    assert_eq!(
        (found.file.as_str(), found.commits, found.used),
        (".git-blame-ignore-revs", 1, true)
    );
    assert!(
        blame.command.contains("--ignore-revs-file .git-blame-ignore-revs"),
        "{}",
        blame.command
    );

    // Off, the list is still found, and not used.
    let off = BlameOptions {
        ignore_whitespace: false,
        ignore_revs: false,
    };
    let blame = repo.blame_with("f.txt", "HEAD", &off, &stop).unwrap();
    assert_eq!(owners(&blame), owners(&plain));
    assert_eq!(
        blame.command,
        format!("git blame --no-ignore-revs-file {format} -- f.txt")
    );
    let copied = fx.git(&blame.command.split_whitespace().skip(1).collect::<Vec<_>>());
    assert!(copied.starts_with(&format[..7]));
    assert!(!blame.ignore_revs.unwrap().used);
}

#[test]
fn a_list_git_cant_read_or_a_missing_one_in_settings_doesnt_stop_blame() {
    let mut fx = Fixture::new();
    let first = fx.commit("f.txt", "one\n", "One");
    // Set in git's settings and not there, git itself would stop.
    fx.git(&["config", "blame.ignoreRevsFile", ".missing-revs"]);
    let repo = Repo::open(fx.path()).unwrap();
    let options = BlameOptions {
        ignore_whitespace: false,
        ignore_revs: true,
    };
    let stop = AtomicBool::new(false);
    let blame = repo.blame_with("f.txt", "HEAD", &options, &stop).unwrap();
    assert_eq!(owners(&blame), std::slice::from_ref(&first));
    assert_eq!(blame.ignore_revs, None);

    fx.write(".missing-revs", "not a commit\n");
    let blame = repo.blame_with("f.txt", "HEAD", &options, &stop).unwrap();
    assert_eq!(owners(&blame), [first]);
    let found = blame.ignore_revs.unwrap();
    assert_eq!(found.file, ".missing-revs", "the file git's settings name comes first");
    assert!(!found.used);
    assert!(found.problem.unwrap().contains("not a commit"));
}
