//! Test-only adapter. Keep the fixture IDs and ranges comparable across scanner versions.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;
use std::time::Instant;

use super::{assignments, check_with, first_hit, formats, protocols, scan};

mod versions;

type Hit = (String, (usize, usize));

fn hits(line: &str) -> BTreeSet<Hit> {
    scan(line, &super::OwnRules::default()).into_iter().collect()
}

// No source text, paths or values in the report. The file number is its position
// in the frozen manifest. Count matching lines separately from individual rules.
fn all_hits(line: &str, path: &str) -> BTreeSet<Hit> {
    let mut hits = BTreeSet::new();
    let mut record = |id: &str, span| {
        hits.insert((id.to_owned(), span));
        hits.len() < super::SPAN_LIMIT
    };
    if formats::visit(
        line,
        assignments::syntax(Some(path)),
        false,
        &mut |rule, (start, end)| record(&versions::id(rule.id, &line[start..end]), (start, end)),
    ) && protocols::visit(line, false, &mut |kind, span| record(kind, span))
    {
        assignments::visit(
            line,
            assignments::syntax(Some(path)),
            &super::OwnRules::default(),
            super::ScanMode::All,
            &mut record,
        );
    }
    hits
}

fn audit(root: &Path) {
    let list = fs::read_to_string(root.join("files")).unwrap();
    let mut lines = 0;
    let mut matched = 0;
    let mut total = 0;
    for (file, path) in list.lines().enumerate() {
        let input = fs::read_to_string(root.join(path)).unwrap();
        for (i, line) in input.lines().enumerate() {
            lines += 1;
            matched +=
                usize::from(first_hit(line, assignments::syntax(Some(path)), &super::OwnRules::default()).is_some());
            for (rule, (start, end)) in all_hits(line, path) {
                println!("source={file}:{} rule={rule:?} range={start}..{end}", i + 1);
                total += 1;
            }
        }
    }
    println!(
        "files={} lines={lines} matched_lines={matched} all_hits={total}",
        list.lines().count()
    );
}

fn measure(dir: &Path) {
    let mut paths: Vec<_> = fs::read_dir(dir).unwrap().map(|p| p.unwrap().path()).collect();
    paths.sort();
    assert!(!paths.is_empty());
    for path in paths {
        let input = fs::read_to_string(&path).unwrap();
        let start = Instant::now();
        let matched = input.lines().filter(|line| check_with(line, &[]).is_some()).count();
        let elapsed = start.elapsed();
        let case = path.file_name().unwrap().to_str().unwrap();
        println!("case={case} match_us={} matched_lines={matched}", elapsed.as_micros());
    }
}

#[test]
fn rule_corpus() {
    if let Some(dir) = std::env::var_os("OXBOW_SECRETS_FIXTURES") {
        measure(Path::new(&dir));
    }
    if let Some(root) = std::env::var_os("OXBOW_SECRETS_CORPUS") {
        audit(Path::new(&root));
    }

    let github = format!("ghp_{}", "A".repeat(36));
    let aws = format!("AKIA{}", "B".repeat(16));
    let both = format!("{github} {aws}");
    let expected = BTreeSet::from([
        ("GitHub token".into(), (0, github.len())),
        ("AWS access key".into(), (github.len() + 1, both.len())),
    ]);
    assert_eq!(hits(&both), expected);

    let file = format!("{github}\n").repeat(51);
    let all: Vec<_> = file
        .lines()
        .enumerate()
        .flat_map(|(i, line)| hits(line).into_iter().map(move |hit| (i + 1, hit)))
        .collect();
    assert_eq!(all.len(), 51);
    assert_eq!(all[50], (51, ("GitHub token".into(), (0, github.len()))));

    for marker in ["oxbow:allow", "gitleaks:allow"] {
        let allowed = format!("{github} # {marker}");
        assert!(check_with(&allowed, &[]).is_none());
        assert_eq!(hits(&allowed), hits(&github));
        assert!(check_with(&github, &[]).is_some());
    }
    println!("allow=2 ignored_lines=2 following_lines_detected=2");

    // Baseline gaps are measurements, not required failures. Keep the expected
    // ranges independent of what the matcher returns.
    let mut totals: BTreeMap<String, [usize; 3]> = BTreeMap::new();
    let mut score = |id: &str, line: &str, expected: BTreeSet<Hit>| {
        let found = all_hits(
            line,
            if matches!(id, "short" | "token" | "key" | "secret" | "comma") {
                ".env"
            } else if id == "json" {
                "example.json"
            } else {
                "example.rs"
            },
        );
        for (rule, _) in found.intersection(&expected) {
            totals.entry(rule.clone()).or_default()[0] += 1;
        }
        for (rule, _) in found.difference(&expected) {
            totals.entry(rule.clone()).or_default()[1] += 1;
            println!("fixture={id} extra={rule:?}");
        }
        for (rule, _) in expected.difference(&found) {
            totals.entry(rule.clone()).or_default()[2] += 1;
            println!("fixture={id} missed={rule:?}");
        }
    };
    score(
        "dual",
        &both,
        BTreeSet::from([
            ("github/ghp_".into(), (0, github.len())),
            ("aws/AKIA".into(), (github.len() + 1, both.len())),
        ]),
    );
    for (id, rule, prefix, value) in [
        ("docs", "github/ghp_", "// example: ", github),
        ("pem", "pem", "", concat!("-----BEGIN ", "PRIVATE KEY-----").into()),
        ("gl", "gitlab-pat/plain", "", format!("glpat-{}", "C".repeat(20))),
        ("sl", "slack/xoxb-", "", format!("xoxb-{}", "D".repeat(28))),
        (
            "wh",
            "slack-hook",
            "",
            concat!("hooks.slack.com/", "services/T111/B222/FAKE").into(),
        ),
        ("stripe", "stripe/sk_test_", "", format!("sk_test_{}", "E".repeat(24))),
        ("google", "google", "", format!("AIza{}", "F".repeat(35))),
        ("google-end", "google", "", format!("AIza{}-", "G".repeat(34))),
        ("generic-sk", "generic-sk", "", format!("sk-{}", "H".repeat(48))),
        ("openai", "openai/sk-proj-", "", format!("sk-proj-{}", "H".repeat(48))),
        ("pypi", "pypi", "", format!("pypi-{}", "J".repeat(85))),
        ("short", "Password", concat!("DB_PASSWORD", "="), "Abc123".into()),
        (
            "comma",
            "Password",
            concat!("DB_PASSWORD", "="),
            ",Blue34,River43".into(),
        ),
        ("basic", "Basic credentials", "Authorization: Basic ", "dTpw".into()),
        ("dsn", "Password in DSN", concat!("Server=db;Pwd", "="), "Blue34".into()),
        (
            "jwt",
            "JWT",
            "",
            concat!("eyJhbGciOiJIUzI1NiJ9", ".e30.", "ZGVtbw").into(),
        ),
        ("token", "Token", concat!("TOKEN", "="), "abcdef123".into()),
        ("key", "API key", concat!("API_KEY", "="), "abcdef123".into()),
        ("secret", "Secret", concat!("CLIENT_SECRET", "="), "abcdef123".into()),
    ] {
        let line = format!("{prefix}{value}");
        score(id, &line, BTreeSet::from([(rule.into(), (prefix.len(), line.len()))]));
    }
    for (id, rule, prefix, value, suffix) in [
        (
            "json",
            "Password",
            r##"{"items":["#"],"password":""##,
            "Demo34",
            r#""}"#,
        ),
        ("template", "Bearer token", "{authorization: `Bearer ", "Demo34", "`}"),
        ("aws-boundary", "aws/AKIA", "", aws.as_str(), "-note"),
    ] {
        let line = format!("{prefix}{value}{suffix}");
        score(
            id,
            &line,
            BTreeSet::from([(rule.into(), (prefix.len(), prefix.len() + value.len()))]),
        );
    }
    let anthropic = format!("sk-ant-{}", "I".repeat(48));
    score(
        "overlap",
        &anthropic,
        BTreeSet::from([("anthropic".into(), (0, anthropic.len()))]),
    );
    score(
        "url",
        concat!("https://demo", ":fake123@invalid.test"),
        BTreeSet::from([("Password in URL".into(), (13, 20))]),
    );
    for (id, line) in [
        ("empty", concat!("DB_PASSWORD", "=")),
        ("reference", "TOKEN=${TOKEN}"),
        ("placeholder", "TOKEN=***"),
        ("not-basic", "Authorization: Basic ZGVtbw=="),
        ("not-jwt", "org.demo.project"),
        ("dsn-reference", "Server=db;Pwd=${TOKEN}"),
        ("template-reference", "{authorization: `Bearer ${accessToken}`}"),
        ("code", "token = authenticationResult"),
        ("counter", "max_tokens = 12345678"),
        ("type", "secrets: Vec<oxbow_core::SecretFinding>"),
        ("option", "pub secrets: Option<Box<Vec<crate::secrets::SecretFinding>>>"),
        ("prop", "tokenFirst={model.signIn.tokenFirst}"),
        ("field", r#"tokenFirst: model.account?.method === "token""#),
    ] {
        score(id, line, BTreeSet::new());
    }
    use super::formats::secret_samples::{additional, samples};
    for (kind, field, value) in samples().into_iter().chain(additional()) {
        let line = format!("{field}{value}");
        let result = check_with(&line, &[]);
        let expected = (kind.to_owned(), (field.len(), line.len()));
        assert_eq!(result, Some(expected.clone()));
        // Both the provider and a generic assignment describe the same range.
        let rule_id = versions::expected(kind, field, &value);
        let mut labels = BTreeSet::from([(rule_id, expected.1)]);
        match field {
            concat!("CI_JOB_TOKEN", "=") | concat!("GITLAB_TOKEN", "=") => {
                labels.insert(("Token".into(), expected.1));
            }
            "https://api.groq.com/ Authorization: Bearer " => {
                labels.insert(("Bearer token".into(), expected.1));
            }
            concat!("XAI_API_KEY", "=") => {
                labels.insert(("API key".into(), expected.1));
            }
            _ => {}
        }
        score(kind, &line, labels);
    }
    // Context-only variants must contribute their own ID even when a generic
    // assignment or URL password detector also recognizes exactly that range.
    for prefix in versions::GL {
        let value = format!("{prefix}{}", "Z".repeat(24));
        let field = concat!("GITLAB_TOKEN", "=");
        let span = (field.len(), field.len() + value.len());
        score(
            "field",
            &format!("{field}{value}"),
            BTreeSet::from([(format!("gitlab-field/{prefix}"), span), ("Token".into(), span)]),
        );
    }
    for (prefix, host, version) in versions::GL
        .iter()
        .map(|p| (*p, "gitlab.com", format!("gitlab-url/{p}")))
        .chain([("dckr_pat_", "hub.docker.com", "docker-url".to_owned())])
    {
        let url = "https://demo:";
        let value = format!("{prefix}{}", "Z".repeat(24));
        let span = (url.len(), url.len() + value.len());
        score(
            "provider-url",
            &format!("{url}{value}@{host}/"),
            BTreeSet::from([(version, span), ("Password in URL".into(), span)]),
        );
    }
    for (rule, [tp, fp, missed]) in totals {
        println!("rule={rule:?} tp={tp} fp={fp} missed={missed}");
        assert_eq!((fp, missed), (0, 0), "{rule}");
    }
    println!("rule_corpus_complete");
}
