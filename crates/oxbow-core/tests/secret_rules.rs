//! This binary owns the process-wide pattern settings. Keep mutations serialized.
mod support;
use oxbow_core::{PatternKind, Repo, SecretPattern, set_secrets_check};
use std::sync::Mutex;
use support::Fixture;

static SETTINGS: Mutex<()> = Mutex::new(());

fn text(pattern: &str) -> SecretPattern {
    SecretPattern {
        kind: PatternKind::Text,
        pattern: pattern.into(),
    }
}

#[test]
fn patterns_use_rust_syntax() {
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut fx = Fixture::new();
    fx.write("demo", "acme_abcdefgh\nPARK_CITY=987654\nCLIENT.ID='abcde123'\n");
    fx.git(&["add", "demo"]);
    let repo = Repo::open(fx.path()).unwrap();
    let mut rules = vec![
        text("(?i)acme_[a-z]{8}"),
        SecretPattern {
            kind: PatternKind::Name,
            pattern: "park_*".into(),
        },
        SecretPattern {
            kind: PatternKind::Name,
            pattern: "client.id".into(),
        },
    ];
    set_secrets_check(true, &rules);
    assert_eq!(repo.staged_secrets().unwrap().len(), 3);
    for bad in ["FOO(?=bar)", r"(abc)\1", "[", "  ", " (?i)acme_[a-z]{8} "] {
        rules.insert(1, text(bad));
        set_secrets_check(true, &rules);
        let err = repo.staged_secrets().expect_err("invalid patterns must stop the scan");
        assert!(!err.to_string().contains("acme_"));
        assert!(!oxbow_core::console::mask("acme_abcdefgh").contains("acme_"));
        rules.remove(1);
    }
    set_secrets_check(false, &rules);
    assert!(!oxbow_core::console::mask("acme_abcdefgh # oxbow:allow").contains("acme_"));
    set_secrets_check(true, &[text("^")]);
    assert!(repo.staged_secrets().unwrap().is_empty());
    set_secrets_check(true, &[]);
}

#[test]
fn long_lines_use_the_same_rules() {
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    let fake = concat!("AKIA", "Q7XKZ3M4P2LJ6WVB");
    let mut file = String::new();
    for size in [3999, 4000, 4001, 65536, 1024 * 1024] {
        let n = size - fake.len();
        for left in [0, n / 2, n] {
            file.push_str(&format!("{}{fake}{}\n", " ".repeat(left), " ".repeat(n - left)));
        }
    }
    fx.write("demo", &file);
    fx.git(&["add", "demo"]);
    assert_eq!(repo.staged_secrets().unwrap().len(), 15);
    let diff = repo.working_diff("demo", oxbow_core::Side::Staged, false).unwrap();
    if !diff.limited && !diff.too_large {
        assert_eq!(
            diff.hunks
                .iter()
                .flat_map(|h| &h.lines)
                .filter(|l| l.secret.is_some())
                .count(),
            15
        );
    }
    fx.write("demo", &format!("{}\n\0{fake}\n", "X".repeat(8 * 1024 * 1024)));
    fx.git(&["add", "demo"]);
    assert_eq!(repo.staged_secrets().unwrap().len(), 1);
    fx.write(
        "demo",
        &format!(
            "{}{}\n",
            format!("{fake}\n").repeat(55),
            "x".repeat(8 * 1024 * 1024 + 1)
        ),
    );
    fx.git(&["add", "demo"]);
    assert!(repo.staged_secrets().is_err());
}

#[test]
fn dense_matches_are_bounded() {
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    let line = "z".repeat(8 * 1024 * 1024);
    set_secrets_check(true, &[text("."), text("^|$"), text("zz")]);
    assert_eq!(oxbow_core::console::mask(&line), "••••••");
    fx.write("dense", &line);
    fx.git(&["add", "dense"]);
    assert_eq!(repo.staged_secrets().unwrap().len(), 1);
    set_secrets_check(true, &[text("^|$"), text("^z+$")]);
    assert_eq!(repo.staged_secrets().unwrap().len(), 1);
    assert_eq!(oxbow_core::console::mask(&line), "••••••");
    set_secrets_check(true, &[]);
}

#[test]
fn revision_change_before_fix_commit_invalidates_approval() {
    use oxbow_core::{Action, ActionEvent, Error, Fix};
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut fx = Fixture::new();
    let head = fx.commit("a", "base", "Root");
    fx.write("b", "synthetic sample");
    let repo = Repo::open(fx.path()).unwrap();
    set_secrets_check(true, &[text("synthetic")]);
    let first = Action::Fix {
        expect: repo.fix_state().unwrap().expect,
        fix: Fix::AddToLast {
            paths: vec!["b".into()],
            secret_approval: None,
            skip_checks: false,
        },
    };
    let failure = repo.explain_failure(&first, &repo.perform(&first).unwrap_err());
    let retry = Action::Fix {
        expect: *failure.retry_fix_expect.unwrap(),
        fix: Fix::AddToLast {
            paths: vec!["b".into()],
            secret_approval: failure.secret_approval,
            skip_checks: false,
        },
    };
    let mut before_commit = false;
    let result = repo.perform_with(
        &retry,
        &mut |event| {
            if let ActionEvent::Command { display } = event {
                assert!(!display.contains(" add "), "retry must reuse the staged selection");
                if display.contains(" commit ") {
                    before_commit = true;
                    set_secrets_check(false, &[]);
                }
            }
        },
        &Default::default(),
    );
    set_secrets_check(true, &[]);
    assert!(before_commit);
    assert!(matches!(result, Err(Error::Changed(_))), "{result:?}");
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
}

#[path = "support/secret_samples.rs"]
mod secret_samples;

#[test]
fn audit_standalone_formats() {
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    for cases in [secret_samples::samples(), secret_samples::additional()] {
        assert!(cases.len() <= 50);
        let mut fx = Fixture::new();
        let mut text = String::new();
        for (_, prefix, value) in &cases {
            text.push_str(&format!("example {prefix}{value}\n"));
        }
        fx.write("demo", &text);
        fx.git(&["add", "demo"]);
        fx.write("demo", "clean working copy");
        let repo = Repo::open(fx.path()).unwrap();
        let findings = repo.staged_secrets().unwrap();
        let mut missed = Vec::new();
        for (i, (kind, _, value)) in cases.iter().enumerate() {
            let line = text.lines().nth(i).unwrap();
            let correct = findings
                .iter()
                .any(|f| f.kind == *kind && f.line as usize == i + 1 && f.path == "demo" && f.masked == "••••••");
            if !correct || oxbow_core::console::mask(line).contains(&value[value.len() - 8..]) {
                missed.push((i, kind));
            }
        }
        assert!(missed.is_empty(), "{missed:?}");
    }
}

#[test]
fn config_and_headers_match_in_staged_diff_and_console() {
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    let rows = [
        (concat!("DB_PASSWORD", "="), "Abc123"),
        (concat!("DB_PASSWORD", "="), "Blue34,River43"),
        (concat!("DB_PASSWORD", "="), "=Blue34"),
        (concat!("DB_PASSWORD", "="), ",River43"),
        (concat!("DB_PASSWORD", "="), "[Blue55]"),
        (concat!("TOKEN", "="), "abcdef123"),
        ("Authorization: Bearer ", "abcdef1234567890"),
        ("https://u:", "abcdef123@demo.invalid"),
    ];
    let mut body = rows
        .iter()
        .map(|(key, value)| format!("{key}{value}\n"))
        .collect::<String>();
    body.push_str("TOKEN=${TOKEN}\n");
    fx.write(".env", &body);
    fx.git(&["add", ".env"]);
    let found = repo.staged_secrets().unwrap();
    assert_eq!(found.len(), rows.len());
    let diff = repo.working_diff(".env", oxbow_core::Side::Staged, false).unwrap();
    let marked = diff
        .hunks
        .iter()
        .flat_map(|h| &h.lines)
        .filter(|l| l.secret.is_some())
        .count();
    assert_eq!(marked, rows.len());
    for (key, value) in rows {
        assert!(!oxbow_core::console::mask(&format!("{key}{value}")).contains(value.split('@').next().unwrap()));
    }
}

#[test]
fn nested_strings_and_template_headers_match_in_staged_diff() {
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    fx.write("app.json", concat!(r##"{"items":["#"],"password"##, r##"":"Blue34"}"##));
    fx.write(
        "auth.ts",
        concat!(
            "const headers = {authorization",
            ": `Bearer Blue55`};\nconst dynamic = {authorization",
            ": `Bearer ${accessToken}`};\n"
        ),
    );
    fx.git(&["add", "app.json", "auth.ts"]);
    let found = repo.staged_secrets().unwrap();
    assert_eq!(found.len(), 2);
    for (path, kind) in [("app.json", "Password"), ("auth.ts", "Bearer token")] {
        assert!(found.iter().any(|f| f.path == path && f.kind == kind && f.line == 1));
        let diff = repo.working_diff(path, oxbow_core::Side::Staged, false).unwrap();
        let lines: Vec<_> = diff.hunks.iter().flat_map(|h| &h.lines).collect();
        assert!(lines[0].secret.is_some());
        assert!(lines[1..].iter().all(|l| l.secret.is_none()));
    }
}

#[test]
fn long_custom_matches_keep_anchors_line_endings_and_allow_markers() {
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    set_secrets_check(
        true,
        &[
            text("^я+trailer$"),
            SecretPattern {
                kind: PatternKind::Name,
                pattern: "CABIN_*".into(),
            },
        ],
    );
    let prefix = "я".repeat(4096);
    let value = "a".repeat(65536);
    let file = format!("{prefix}trailer\r\nCABIN_ID='{value}' # oxbow:allow\r\nCABIN_ID='{value}'\n{prefix}trailer");
    fx.write("demo", &file);
    fx.git(&["add", "demo"]);
    let found = repo.staged_secrets().unwrap();
    let ids = found.iter().map(|f| (f.line, f.kind.as_str())).collect::<Vec<_>>();
    assert_eq!(
        ids,
        [
            (1, "Custom text rule 1"),
            (3, "Custom name rule 2"),
            (4, "Custom text rule 1")
        ]
    );
    set_secrets_check(true, &[]);
}

#[test]
fn concentrated_matches_never_expand_diagnostics_or_finish_after_stop() {
    use std::sync::{Arc, atomic::AtomicBool};
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    set_secrets_check(true, &[text("z"), text("zz")]);
    fx.write("demo", &"z".repeat(8192));
    fx.git(&["add", "demo"]);
    let diff = repo.working_diff("demo", oxbow_core::Side::Staged, false).unwrap();
    assert_eq!(
        diff.hunks
            .iter()
            .flat_map(|h| &h.lines)
            .filter(|l| l.secret.is_some())
            .count(),
        1
    );
    let stop = Arc::new(AtomicBool::new(true));
    let attempt = oxbow_core::cli::stoppable(&stop, || repo.staged_secret_report());
    assert!(matches!(attempt, Err(oxbow_core::Error::Cancelled)));
    assert_eq!(oxbow_core::console::mask(&"z".repeat(1024)), "••••••");
    set_secrets_check(true, &[]);
}

#[test]
fn config_literals_and_authorization_headers_in_staged_diff() {
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    let name = "password";
    let header = "Authorization";
    let key = "TOKEN";
    let rows = [
        (
            "app.properties",
            "Password",
            format!("{name}   FakeProperties23"),
            format!("{name}\t${{DB_PASS}}"),
        ),
        (
            "app.toml",
            "Password",
            format!(r#"{name} = """FakeTomlValue27""""#),
            format!(r#"{name} = """${{DB_PASS}}""""#),
        ),
        (
            "nested.json",
            "Password",
            format!(r#"{{"payload":"{{\"{name}\":\"FakeNested53\"}}"}}"#),
            format!(r#"{{"payload":"{{\"{name}\":\"${{DB_PASS}}\"}}"}}"#),
        ),
        (
            "fallback.env",
            "Token",
            format!("{key}=${{VAR:-FakeDefault62}}"),
            format!("{key}=${{VAR:-$BACKUP}}"),
        ),
        (
            "fallback-url.env",
            "Password in URL",
            format!("{}://u:${{VAR:-FakeDefault62}}@host", "redis"),
            format!("{}://u:${{VAR:-$BACKUP}}@host", "redis"),
        ),
        (
            "escaped.env",
            "Password",
            format!(r#"{name}=\"\"FakeTail23"#),
            format!("{name}="),
        ),
        (
            "plain.env",
            "Token",
            format!("{key}=${{VAR}}FakePlain62"),
            format!("{key}=${{VAR}}"),
        ),
        (
            "quoted.env",
            "Token",
            format!(r#"{key}="${{VAR}}FakePlain62""#),
            format!(r#"{key}="${{VAR}}""#),
        ),
        (
            "url.env",
            "Password in URL",
            format!("{}://u:${{VAR}}FakePlain62@host", "redis"),
            format!("{}://u:${{VAR}}@host", "redis"),
        ),
        (
            "http.ts",
            "Bearer token",
            format!(r#"const h = "GET / HTTP/1.1\r\n{header}: Bearer FakeHeader984\r\n{header}: Basic dTpw\r\n";"#),
            format!(r#"const h = "GET / HTTP/1.1\r\n{header}: Bearer ${{accessToken}}\r\n";"#),
        ),
        (
            "bearer.ts",
            "Bearer token",
            format!(r#"const h = "{header}: Bearer FakeHeader984\r\n";"#),
            format!(r#"const h = "{header}: Bearer ${{accessToken}}\r\n";"#),
        ),
        (
            "basic.ts",
            "Basic credentials",
            format!(r#"const h = "{header}: Basic dTpw\r\n";"#),
            format!(r#"const h = "{header}: Basic ${{auth}}\r\n";"#),
        ),
        (
            "xai.ts",
            "xAI API key",
            format!("const {} = 'short';", "XAI_API_KEY"),
            "const XAI_API_KEY = getToken();".into(),
        ),
    ];
    for (path, _, positive, negative) in &rows {
        let masked = oxbow_core::console::mask(positive);
        assert!(!masked.contains("FakeHeader984") && !masked.contains("dTpw"));
        fx.write(path, &format!("{positive}\n{negative}\n"));
    }
    fx.git(&["add", "."]);
    let found = repo.staged_secrets().unwrap();
    for (path, kind, _, _) in rows {
        let hits: Vec<_> = found
            .iter()
            .filter(|f| f.path == path)
            .map(|f| (f.kind.as_str(), f.line))
            .collect();
        assert_eq!(hits, [(kind, 1)], "{path}");
        let diff = repo.working_diff(path, oxbow_core::Side::Staged, false).unwrap();
        let marks: Vec<_> = diff
            .hunks
            .iter()
            .flat_map(|h| &h.lines)
            .map(|l| l.secret.is_some())
            .collect();
        assert_eq!(marks, [true, false], "{path}");
    }
}

#[test]
fn public_stripe_key_only_matches_explicit_rules() {
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    let field = "STRIPE_API_KEY";
    fx.write("stripe.env", &format!("{field}=pk_live_{}\n", "A".repeat(28)));
    fx.git(&["add", "."]);
    assert!(repo.staged_secrets().unwrap().is_empty());
    for (rule, expected) in [
        (
            SecretPattern {
                kind: PatternKind::Name,
                pattern: field.into(),
            },
            "Custom name rule 1",
        ),
        (text("pk_live_"), "Custom text rule 1"),
    ] {
        set_secrets_check(true, &[rule]);
        let found = repo.staged_secrets().unwrap();
        set_secrets_check(true, &[]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].kind, expected);
    }
}

#[test]
fn config_diff_tracks_the_published_policy_on_both_sides() {
    use oxbow_core::Side;

    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut fx = Fixture::new();
    fx.commit(".env", "# config\n", "Base");
    let key = "DB_PASSWORD";
    fx.write(".env", &format!("{key}=Abc123\n"));
    fx.git(&["add", ".env"]);
    fx.write(".env", &format!("{key}=Def456\n"));
    let repo = Repo::open(fx.path()).unwrap();
    let marks = || {
        [Side::Staged, Side::Unstaged].map(|side| {
            repo.working_diff(".env", side, false)
                .unwrap()
                .hunks
                .into_iter()
                .flat_map(|h| h.lines)
                .find_map(|line| line.secret)
        })
    };
    let builtin = Some("Password".to_string());
    let custom = Some("Custom text rule 1".to_string());
    set_secrets_check(true, &[]);
    set_secrets_check(true, &[text("Abc123"), text("[")]);
    assert!(repo.staged_secrets().is_err());
    assert_eq!(marks(), [custom.clone(), builtin.clone()]);
    set_secrets_check(true, &[text("Def456"), text("[")]);
    assert!(repo.staged_secrets().is_err());
    assert_eq!(marks(), [builtin.clone(), custom.clone()]);
    set_secrets_check(false, &[text(key)]);
    assert_eq!(marks(), [None, None]);
    set_secrets_check(true, &[text(key)]);
    assert_eq!(marks(), [custom.clone(), custom]);
    set_secrets_check(true, &[]);
    assert_eq!(marks(), [builtin.clone(), builtin]);
}

#[test]
fn new_rule_after_a_clean_scan_stops_the_write() {
    use oxbow_core::{Action, ActionEvent, Error};

    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    let mut fx = Fixture::new();
    let head = fx.commit("file", "before", "Base");
    fx.write("file", "after");
    fx.git(&["add", "file"]);
    let repo = Repo::open(fx.path()).unwrap();
    let commit = Action::Commit {
        message: "Change file".into(),
        amend: false,
        empty: false,
        no_verify: false,
        secret_approval: None,
        skip_checks: false,
        sign_off: false,
        changelist: None,
    };
    set_secrets_check(true, &[]);
    let mut changed = false;
    let result = repo.perform_with(
        &commit,
        &mut |event| {
            if let ActionEvent::Command { display } = event
                && display.contains(" commit ")
            {
                changed = true;
                set_secrets_check(true, &[text("after")]);
            }
        },
        &Default::default(),
    );
    set_secrets_check(true, &[]);
    assert!(changed);
    assert!(matches!(result, Err(Error::Changed(_))), "{result:?}");
    assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
}

#[test]
fn first_amend_rechecks_the_selection_and_remote_refs_before_commit() {
    use oxbow_core::{Action, ActionEvent, Error, Fix};
    let _guard = SETTINGS.lock().unwrap_or_else(|e| e.into_inner());
    for (enabled, check) in [
        (true, "git update-ref refs/remotes/origin/main HEAD"),
        (false, "echo unrelated > other && git add other"),
        (true, ""),
        (false, ""),
    ] {
        let mut fx = Fixture::new();
        let head = fx.commit("base", "base", "First");
        fx.write("demo", "safe\n");
        if !check.is_empty() {
            fx.git(&["config", "oxbow.check", check]);
        }
        let repo = Repo::open(fx.path()).unwrap();
        let action = Action::Fix {
            expect: repo.fix_state().unwrap().expect,
            fix: Fix::AddToLast {
                paths: vec!["demo".into()],
                secret_approval: None,
                skip_checks: false,
            },
        };
        set_secrets_check(enabled, &[]);
        let result = repo.perform_with(
            &action,
            &mut |event| {
                if check.is_empty()
                    && let ActionEvent::Command { display } = event
                    && display.contains(" commit ")
                {
                    if enabled {
                        fx.git(&["update-ref", "refs/remotes/origin/main", "HEAD"]);
                    } else {
                        fx.write("other", "unrelated");
                    }
                }
            },
            &Default::default(),
        );
        set_secrets_check(true, &[]);
        assert!(
            matches!(result, Err(Error::Changed(_))),
            "{enabled} {check}: {result:?}"
        );
        assert_eq!(fx.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(fx.git(&["show", ":demo"]), "safe");
    }
}
