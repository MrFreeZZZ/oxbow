//! A process of its own: this test changes the application-wide patterns.
mod support;
use oxbow_core::{Action, Error, Repo};
use support::Fixture;

#[test]
fn the_console_keeps_no_secret() {
    let mut fx = Fixture::new();
    fx.commit("a.txt", "a\n", "First");
    // Fake keys, split so that secret scanners don't take this file for a leak.
    let secrets = [
        concat!("sk-proj-", "Q7XKZ3M4P2LJ6WVBq7xkz3m4p2lj6wvbQ7XK"),
        concat!("AKIA", "Q7XKZ3M4P2LJ6WVB"),
        concat!("sk_", "live_4eC39HqLyjWDarjtT1zdp7dc"),
        "audit-password-123",
        "a8f3k29dk3m1xq",
        "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun",
        "acme_0badf00d",
    ];
    oxbow_core::set_secrets_check(
        true,
        &[oxbow_core::SecretPattern {
            kind: oxbow_core::PatternKind::Text,
            pattern: r"acme_[0-9a-f]{8}".into(),
        }],
    );
    fx.write(
        "deploy.env",
        &format!(
            "OPENAI = {}\nAWS_ACCESS_KEY_ID={}\nstripe: '{}'\nPASSWORD = \"{}\"\nAPI_KEY=\"{}\"\n\
             -----BEGIN RSA {} KEY-----\n{}\n-----END RSA PRIVATE KEY-----\nid = {}\n",
            secrets[0], secrets[1], secrets[2], secrets[3], secrets[4], "PRIVATE", secrets[5], secrets[6]
        ),
    );
    // What the check before a commit lets through is still masked in the log.
    fx.write(
        "notes.txt",
        &format!(
            "{aws} # oxbow:allow\n{aws} {long}\n{nine}\n",
            aws = secrets[1],
            long = "x".repeat(4100),
            nine = [secrets[1]; 9].join(" ")
        ),
    );
    fx.git(&["add", "deploy.env", "notes.txt"]);
    let repo = Repo::open(fx.path()).unwrap();
    let stopped: Result<String, Error> = oxbow_core::console::scope(
        Some(fx.path()),
        oxbow_core::console::EntryKind::Action,
        "Commit",
        || {
            repo.perform(&Action::Commit {
                message: "Example".into(),
                amend: false,
                empty: false,
                no_verify: false,
                secret_approval: None,
                skip_checks: false,
                sign_off: false,
                changelist: None,
            })
        },
    );
    assert!(matches!(stopped, Err(Error::Secrets(_))));
    assert!(repo.operation_log().unwrap().is_empty());
    let entries = oxbow_core::console::entries(Some(fx.path()));
    let action = entries.iter().find(|entry| entry.title == "Commit").unwrap();
    assert!(
        !action
            .commands
            .iter()
            .any(|c| c.display.contains("oxbow.check") || c.role.is_none())
    );
    // Other commands that print the file are masked line by line.
    repo.run(&oxbow_core::GitCommand::new(["diff", "--cached"])).unwrap();
    repo.run(&oxbow_core::GitCommand::new(["show", ":deploy.env"])).unwrap();
    repo.run(&oxbow_core::GitCommand::new(["show", ":notes.txt"])).unwrap();

    let lines = [
        "DB_PASSWORD=Blue34,River43",
        "DB_PASSWORD==Blue34",
        "DB_PASSWORD=,River43",
        "DB_PASSWORD=[Blue55]",
        concat!("{authorization", ": `Bearer Demo77`}"),
        concat!(r##"{"items":["#"],"password"##, r##"":"Blue99"}"##),
        "ordinary line",
    ];
    fx.write("demo.env", &lines.join("\n"));
    fx.git(&["add", "demo.env"]);
    let mut output = Vec::new();
    oxbow_core::console::scope(Some(fx.path()), oxbow_core::console::EntryKind::Action, "Show", || {
        oxbow_core::console::role("check", || {
            oxbow_core::cli::run_streaming_in(
                fx.path(),
                &oxbow_core::GitCommand::new(["show", ":demo.env"]),
                &mut |line| output.push(line.text),
                &Default::default(),
            )
        })
    })
    .unwrap();
    assert_eq!(output.len(), lines.len());
    assert!(output[..lines.len() - 1].iter().all(|line| line.contains("••••••")));
    let log = std::fs::read_to_string(fx.path().join(".git/oxbow/console.jsonl")).unwrap();
    for text in [output.join("\n").as_str(), log.as_str()] {
        assert!(text.contains("ordinary line"));
        for secret in ["Blue34", "River43", "Blue55", "Demo77", "Blue99"] {
            assert!(!text.contains(secret), "unmasked value");
        }
    }
    assert!(log.contains("secrets check"), "{log}");
    assert!(log.contains("not kept"), "{log}");
    for secret in secrets {
        assert!(!log.contains(secret), "{secret} is in the log:\n{log}");
    }
    oxbow_core::set_secrets_check(true, &[]);
}

#[cfg(unix)]
#[test]
fn config_diagnostics_cover_both_streams_error_and_saved_log() {
    use oxbow_core::{GitCommand, console};
    let fx = Fixture::new();
    let repo = Repo::open(fx.path()).unwrap();
    let name = "password";
    let rows = [
        format!("{name}   FakeProperties23"),
        format!("app.properties:1:db.{name}   FakeProperties23"),
        format!(r#"{name}=\"\"FakeTail23"#),
        format!(r#"{name} = """FakeTomlValue27""""#),
        format!(r#"{{"payload":"{{\"{name}\":\"FakeNested53\"}}"}}"#),
        format!("DB_{name}=tiny34"),
        format!("DB_{name}='several synthetic words'"),
        "mode   SafeProperties".to_string(),
        r#"mode = """SafeToml""""#.to_string(),
        r#"{"payload":"{\"mode\":\"SafeNested\"}"}"#.to_string(),
        "ordinary line".to_string(),
    ];
    fx.write("input", &format!("{}\n", rows.join("\n")));
    let mut events = Vec::new();
    let result = console::scope(Some(fx.path()), console::EntryKind::Action, "Diagnostics", || {
        console::role("check", || {
            repo.run_streaming(
                &GitCommand::new(["-c", "cat input; cat input >&2; exit 3"]).program("sh"),
                &mut |line| events.push(line),
                &Default::default(),
            )
        })
    });
    let Err(Error::Command { output, .. }) = result else {
        panic!("expected failed command")
    };
    let check = |text: &str| {
        for visible in ["ordinary line", "SafeProperties", "SafeToml", "SafeNested"] {
            assert!(text.contains(visible));
        }
        assert!(text.contains("••••••"));
        for value in [
            "FakeProperties",
            "FakeTail23",
            "FakeToml",
            "FakeNested",
            "tiny34",
            "several",
            "synthetic",
            "words",
        ] {
            assert!(!text.contains(value), "leaked a configuration value");
        }
    };
    for stderr in [false, true] {
        let stream: Vec<_> = events
            .iter()
            .filter(|l| l.stderr == stderr)
            .map(|l| l.text.as_str())
            .collect();
        assert_eq!(stream.len(), rows.len());
        check(&stream.join("\n"));
    }
    check(&output);
    check(&std::fs::read_to_string(fx.path().join(".git/oxbow/console.jsonl")).unwrap());
}

#[test]
fn failed_patch_and_remote_probe_hide_secrets() {
    use oxbow_core::{GitCommand, setup};
    let mut fx = Fixture::new();
    fx.commit("base", "base\n", "First");
    let repo = Repo::open(fx.path()).unwrap();
    let token = concat!("ghp_", "0123456789abcdefABCDEF");
    let patch = format!("--- a/{token}\n+++ b/{token}\n@@ -1 +1 @@\n-old\n+new\n");
    let err = repo
        .run_with_input(&GitCommand::new(["apply", "--cached", "-"]), Some(patch.as_bytes()))
        .unwrap_err();
    let Error::Command { output, .. } = err else {
        panic!("{err}")
    };
    assert!(!output.contains(token));
    assert!(output.contains("••••••"));
    let url = fx.path().join(token);
    let err = setup::probe_remote(url.to_str().unwrap(), &Default::default()).unwrap_err();
    let Error::Command { command, output, .. } = err else {
        panic!("{err}")
    };
    assert!(!command.contains(token) && command.contains("••••••"));
    assert!(!output.contains(token));
}
