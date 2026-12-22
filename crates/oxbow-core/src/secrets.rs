//! The secrets check: before a commit, the staged lines are searched for what looks like a
//! password, token or private key, so it can be stopped before it is in history. A built-in set
//! of rules (well-known key formats, and names like `API_KEY` or `PASSWORD` that get a value)
//! works together with the user's own patterns from Settings. A line holding `oxbow:allow` (or
//! gitleaks' `gitleaks:allow`) is never flagged.

mod assignments;
#[cfg(test)]
mod corpus;
mod formats;
mod patch;
mod protocols;
#[cfg(test)]
#[path = "../tests/support/mod.rs"]
pub(crate) mod support;

pub(crate) mod guard;
mod rules;
use assignments::{Syntax, syntax};
use guard::{FrozenInput, SecretState, SecretTarget};
#[cfg(test)]
use rules::OwnRule;
use rules::OwnRules;
#[cfg(test)]
use rules::compile;
pub use rules::{
    MAX_SECRET_PATTERN_BYTES, MAX_SECRET_PATTERNS, PatternIssue, PatternProblem, PreparedPolicy, clear_secret_preview,
    secret_rules_revision, set_secret_policy, set_secrets_check, validate_secret_patterns,
};
pub(crate) use rules::{RuleSet, rules_snapshot};
use serde::{Deserialize, Serialize};

use crate::cli::GitCommand;
use crate::error::{Error, Result};
use crate::repo::Repo;

/// More findings than this are not listed: the sheet would be no clearer.
const MAX_FINDINGS: usize = 50;
pub(crate) const LINE_LIMIT: usize = 8 * 1024 * 1024;
pub(crate) const SPAN_LIMIT: usize = 1024;

#[derive(Clone, Default, PartialEq, Eq)]
pub struct SecretReport {
    pub findings: Vec<SecretFinding>,
    pub truncated: bool,
    pub(crate) approval: Option<String>,
    pub(crate) retry_fix_expect: Option<Box<crate::fix::FixExpect>>,
}

impl std::fmt::Debug for SecretReport {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SecretReport")
            .field("findings", &self.findings)
            .field("truncated", &self.truncated)
            .finish_non_exhaustive()
    }
}

/// An added line that looks like it holds a secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretFinding {
    pub path: String,
    /// 1-based, in the new file.
    pub line: u32,
    /// What it looks like, e.g. "GitHub token".
    pub kind: String,
    /// An opaque placeholder, never a slice of the source.
    pub masked: String,
    pub can_unstage: bool,
}

/// A signature of the user's own, from Settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecretPattern {
    pub kind: PatternKind,
    pub pattern: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PatternKind {
    /// A variable or key name, `*` for any characters, matched without regard to case; a line
    /// that gives it a value is flagged.
    Name,
    /// A regular expression for the secret itself.
    Text,
}

pub(crate) fn check_secrets() -> bool {
    rules_snapshot().enabled
}

impl RuleSet {
    pub(crate) fn check_line(&self, line: &str, path: Option<&str>) -> Option<(String, (usize, usize))> {
        first_hit(line, syntax(path), &self.own)
    }
}

#[cfg(test)]
fn check_with(line: &str, own: &[OwnRule]) -> Option<(String, (usize, usize))> {
    first_hit(line, Syntax::Unknown, &OwnRules::from(own.to_vec()))
}

fn first_hit(line: &str, format: Syntax, own: &OwnRules) -> Option<(String, (usize, usize))> {
    let mut first = None;
    visit(line, format, own, ScanMode::First, |kind, span| {
        if !line.contains("oxbow:allow") && !line.contains("gitleaks:allow") {
            first = Some((kind.to_owned(), span));
        }
        false
    });
    first
}

/// The spans of everything on `line` that looks like a secret, for the Console to hide: unlike
/// the check before a commit, a long line or one marked `oxbow:allow` is no reason to keep one.
pub(crate) fn secret_spans(line: &str) -> Option<Vec<(usize, usize)>> {
    let mut spans = Vec::new();
    visit(
        line,
        Syntax::Unknown,
        &rules_snapshot().own,
        ScanMode::Mask,
        |_, span| {
            spans.push(span);
            true
        },
    )
    .then_some(spans)
}

#[cfg(test)]
fn scan(line: &str, own: &OwnRules) -> Vec<(String, (usize, usize))> {
    let mut found = Vec::new();
    visit(line, Syntax::Unknown, own, ScanMode::All, |kind, span| {
        found.push((kind.to_owned(), span));
        true
    });
    found
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ScanMode {
    First,
    #[cfg(test)]
    All,
    Mask,
}

// Stop after the first hit for the commit sheet. Diagnostics must cover every
// match or hide the entire line, including when a pattern produces empty matches.
fn visit(
    line: &str,
    format: Syntax,
    own: &OwnRules,
    mode: ScanMode,
    mut hit: impl FnMut(&str, (usize, usize)) -> bool,
) -> bool {
    let masking = mode == ScanMode::Mask;
    let mut budget = masking.then_some(SPAN_LIMIT);
    macro_rules! count {
        () => {
            if crate::cli::check_stop().is_err() {
                return false;
            }
            if let Some(left) = budget.as_mut() {
                if *left == 0 {
                    return false;
                }
                *left -= 1;
            }
        };
    }
    macro_rules! found {
        ($kind:expr, $span:expr) => {{
            if !hit($kind, $span) {
                return true;
            }
        }};
    }
    for (text, label) in own.texts(line) {
        if line.len() >= 16 * 1024 && crate::cli::check_stop().is_err() {
            return false;
        }
        for m in text.find_iter(line) {
            count!();
            if !m.as_str().trim().is_empty() {
                found!(label, (m.start(), m.end()));
            }
        }
    }
    let mut emit = |kind: &str, span| {
        count!();
        hit(kind, span)
    };
    formats::visit(line, format, masking, &mut |rule, span| emit(rule.kind, span))
        && protocols::visit(line, masking, &mut |kind, span| emit(kind, span))
        && assignments::visit(line, format, own, mode, &mut emit)
}

pub(crate) fn scan_error(reason: &'static str) -> Error {
    Error::SecretScan {
        reason,
        code: None,
        retry_fix_expect: None,
    }
}

pub(crate) fn changed() -> Error {
    Error::Changed("The changes, branch or secret patterns changed. Review them and try again.".into())
}

pub(crate) fn safe_error(error: Error) -> Error {
    match error {
        Error::Changed(_) | Error::Cancelled | Error::SecretScan { .. } => error,
        Error::Command { code, .. } => Error::SecretScan {
            reason: "Git diff failed",
            retry_fix_expect: None,
            code,
        },
        _ => scan_error("Git output could not be read"),
    }
}

struct PatchPath {
    // Keep the original separators and ASCII filename suffix for syntax detection.
    name: String,
    // A display-only escape must never become a literal Unstage pathspec.
    escaped: Option<String>,
}

fn new_path(field: &str) -> Result<PatchPath> {
    let invalid = || scan_error("invalid file header");
    let field = field.strip_suffix('\t').unwrap_or(field);
    let path = if field.starts_with('"') {
        let (bytes, rest) = crate::worktree::unquote_bytes(field).ok_or_else(invalid)?;
        if !rest.is_empty() {
            return Err(invalid());
        }
        bytes
    } else {
        field.as_bytes().to_vec()
    };
    let path = path
        .strip_prefix(b"b/")
        .filter(|p| !p.is_empty() && !p.contains(&0))
        .ok_or_else(invalid)?;
    Ok(match std::str::from_utf8(path) {
        Ok(name) => PatchPath {
            name: name.to_owned(),
            escaped: None,
        },
        Err(_) => PatchPath {
            name: String::from_utf8_lossy(path).into_owned(),
            escaped: Some(format!("\"{}\"", path.escape_ascii())),
        },
    })
}

#[cfg(test)]
fn scan_patch(patch: &str) -> Result<SecretReport> {
    scan_patch_with(patch.as_bytes(), &rules_snapshot())
}

#[cfg(test)]
fn scan_patch_with(patch: &[u8], rules: &RuleSet) -> Result<SecretReport> {
    let mut report = SecretReport::default();
    let mut path = None;
    let mut line = 0u32;
    let mut header = false;
    let mut gitlink = false;
    for bytes in patch.split(|b| *b == b'\n') {
        crate::cli::check_stop()?;
        let bytes = bytes.strip_suffix(b"\r").unwrap_or(bytes);
        if !header && bytes.starts_with(b"-") {
            continue;
        }
        if bytes.len() > LINE_LIMIT + 1 && bytes.starts_with(b"+") {
            return Err(scan_error("an added line exceeds 8 MiB"));
        }
        let text = String::from_utf8_lossy(bytes);
        if text.starts_with("diff --git ") {
            path = None;
            header = true;
            gitlink = false;
        } else if header && let Some(rest) = text.strip_prefix("+++ ") {
            if rest != "/dev/null" {
                path = Some(new_path(rest)?);
            }
        } else if header && !text.starts_with("@@ ") {
            if text.starts_with("index ") || text.starts_with("new mode ") || text.starts_with("new file mode ") {
                gitlink = text.ends_with(" 160000") || gitlink;
            }
        } else if let Some(hunk) = text.strip_prefix("@@ ") {
            header = false;
            line = hunk
                .split_whitespace()
                .nth(1)
                .and_then(|part| part.strip_prefix('+'))
                .and_then(|range| range.split(',').next())
                .and_then(|start| start.parse().ok())
                .ok_or_else(|| scan_error("invalid hunk header"))?;
        } else if let Some(added) = text.strip_prefix('+') {
            let path = path.as_ref().ok_or_else(|| scan_error("missing file header"))?;
            if !gitlink && let Some((kind, _)) = rules.check_line(added, Some(&path.name)) {
                if report.findings.len() == MAX_FINDINGS {
                    report.truncated = true;
                } else {
                    report.findings.push(SecretFinding {
                        path: path.escaped.as_ref().unwrap_or(&path.name).clone(),
                        can_unstage: path.escaped.is_none(),
                        line,
                        kind,
                        masked: crate::console::MASK.to_owned(),
                    });
                }
            }
            crate::cli::check_stop()?;
            line = line.saturating_add(1);
        } else if text.starts_with(' ') {
            line = line.saturating_add(1);
        }
    }
    Ok(report)
}

impl Repo {
    /// What looks like a secret in the lines the next commit adds.
    pub fn staged_secrets(&self) -> Result<Vec<SecretFinding>> {
        Ok(self.staged_secret_report()?.findings)
    }

    pub fn staged_secret_report(&self) -> Result<SecretReport> {
        let input = self.freeze_secret_input(&SecretTarget::Index).map_err(safe_error)?;
        let report = self.scan_frozen(&input)?;
        self.verify_secret_state(&SecretTarget::Index, &input.state)?;
        Ok(report)
    }

    pub(crate) fn verify_secret_state(&self, target: &SecretTarget<'_>, state: &SecretState) -> Result<()> {
        if &self.capture_secret_state(target).map_err(safe_error)? != state {
            return Err(changed());
        }
        Ok(())
    }

    pub(crate) fn check_secret_target(&self, target: &SecretTarget<'_>) -> Result<SecretState> {
        let input = self.freeze_secret_input(target).map_err(safe_error)?;
        let report = self.scan_frozen(&input)?;
        if !report.findings.is_empty() {
            return Err(Error::Secrets(report));
        }
        Ok(input.state)
    }

    pub(crate) fn scan_frozen(&self, input: &FrozenInput) -> Result<SecretReport> {
        let rules = rules_snapshot();
        if rules.revision != input.state.revision {
            return Err(changed());
        }
        if rules.enabled && rules.problem.is_some() {
            return Err(scan_error("invalid secret patterns in Settings"));
        }
        let mut args: Vec<String> = [
            "-c",
            "core.quotePath=true",
            "diff",
            "--cached",
            "--no-color",
            "--no-ext-diff",
            "--no-textconv",
            "--full-index",
            "--no-renames",
            "--submodule=short",
            "--text",
            "-U0",
            // Whatever diff.noprefix or diff.mnemonicPrefix say, the paths read `b/…`.
            "--src-prefix=a/",
            "--dst-prefix=b/",
        ]
        .map(str::to_owned)
        .into();
        args.push(input.base.clone());
        args.push("--".into());
        // The commit records the original OIDs even when Git has local replace refs.
        let command = input
            .index
            .command(GitCommand::new(args).env("GIT_NO_REPLACE_OBJECTS", "1").require_eof());
        let mut scanner = patch::PatchScanner::new(&rules);
        crate::console::without_output(|| self.read_stdout(&command, None, |chunk| scanner.push(chunk)))
            .map_err(safe_error)?;
        let report = scanner.finish()?;
        crate::cli::check_stop()?;
        if rules.revision != secret_rules_revision() {
            return Err(Error::Changed(
                "Secret patterns changed. Review the changes and try again.".into(),
            ));
        }
        Ok(report)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Fake keys, split so that secret scanners don't take this file for a leak.
    const AWS: &str = concat!("AKIA", "Q7XKZ3M4P2LJ6WVB");
    const GITHUB: &str = concat!("gh", "p_R8mZ2kQx7LwP4vTnY9cB3hJd6sFa1EoUi5Gt");
    const STRIPE: &str = concat!("sk_", "live_4eC39HqLyjWDarjtT1zdp7dc");

    fn kind(line: &str) -> Option<String> {
        check_with(line, &[]).map(|(kind, _)| kind)
    }

    #[test]
    fn finds_own_patterns() {
        let own: Vec<OwnRule> = [
            SecretPattern {
                kind: PatternKind::Name,
                pattern: "CLIENT_ID".into(),
            },
            SecretPattern {
                kind: PatternKind::Name,
                pattern: "park_*".into(),
            },
            SecretPattern {
                kind: PatternKind::Text,
                pattern: r"acme_[0-9a-f]{8}".into(),
            },
        ]
        .iter()
        .enumerate()
        .filter_map(compile)
        .collect();
        let kind = |line: &str| check_with(line, &own).map(|(kind, _)| kind);
        assert_eq!(kind(r#"CLIENT_ID = "4471""#).as_deref(), Some("Custom name rule 1"));
        assert_eq!(kind("self.client_id: 4471").as_deref(), Some("Custom name rule 1"));
        assert_eq!(kind(r#"PARK_ID = "88""#).as_deref(), Some("Custom name rule 2"));
        assert_eq!(kind("let id = acme_0badf00d;").as_deref(), Some("Custom text rule 3"));
        assert_eq!(kind(r#"CLIENT_ID = "***""#), None);
        assert_eq!(kind("CLIENT_ID = os.environ[\"CLIENT_ID\"]"), None);
    }

    #[test]
    fn finds_well_known_formats() {
        assert_eq!(
            kind(&format!("AWS_ACCESS_KEY_ID={AWS}")).as_deref(),
            Some("AWS access key")
        );
        assert_eq!(
            kind(&format!(r#"const T = "{GITHUB}";"#)).as_deref(),
            Some("GitHub token")
        );
        assert_eq!(
            kind("-----BEGIN OPENSSH PRIVATE KEY-----").as_deref(),
            Some("Private key")
        );
        assert_eq!(
            kind("url = postgres://app:s3cr3tpw@db:5432/app").as_deref(),
            Some("Password in URL")
        );
        assert_eq!(kind(&format!("stripe = '{STRIPE}'")).as_deref(), Some("Stripe key"));
    }

    #[test]
    fn finds_secret_names_with_a_value() {
        assert_eq!(kind(r#"API_KEY_V7 = "a8f3k29dk3m1""#).as_deref(), Some("API key"));
        assert_eq!(kind("DB_PASSWORD=hunter2hunter2").as_deref(), Some("Password"));
        assert_eq!(
            kind(r#"  "clientSecret": "9f8e7d6c5b4a3210","#).as_deref(),
            Some("Secret")
        );
        assert_eq!(
            kind(concat!(
                "AWS_SECRET_",
                "ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYzEXAMPLEKEY"
            ))
            .as_deref(),
            Some("Secret")
        );
    }

    #[test]
    fn leaves_code_and_placeholders_alone() {
        for line in [
            "API_KEY = os.getenv(\"API_KEY\")",
            "token = settings.API_TOKEN",
            "password: String,",
            "let token: &str = &args.token;",
            r#"PASSWORD = "***""#,
            r#"API_KEY = "<your key>""#,
            "SECRET_KEY=${SECRET_KEY}",
            r#"label = "Enter your password here""#,
            r#"API_KEY = "a8f3k29dk3m1" # oxbow:allow"#,
            "primary_key = 42",
            "url = https://example.com:8080/path",
        ] {
            assert_eq!(kind(line), None, "{line}");
        }
    }

    #[test]
    fn masks_the_secret() {
        let line = format!(r#"TOKEN = "{GITHUB}""#);
        let report = scan_patch(&format!("diff --git a/x b/x\n+++ b/x\n@@ -0,0 +1 @@\n+{line}")).unwrap();
        assert_eq!(report.findings[0].masked, crate::console::MASK);
    }

    #[test]
    fn reads_paths_and_line_numbers_from_a_patch() {
        let patch = &format!(
            "diff --git a/config/deploy.env b/config/deploy.env\n\
                     new file mode 100644\n\
                     --- /dev/null\n\
                     +++ b/config/deploy.env\n\
                     @@ -0,0 +1,3 @@\n\
                     +REGION=eu-central-1\n\
                     +AWS_ACCESS_KEY_ID={AWS}\n\
                     +BUCKET=staging\n\
                     diff --git a/src/config.rs b/src/config.rs\n\
                     --- a/src/config.rs\n\
                     +++ b/src/config.rs\n\
                     @@ -20,0 +21,2 @@ fn x()\n\
                     +// release script\n\
                     +pub const DEPLOY_TOKEN: &str = \"d9f8a7s6d5f4g3h2\";\n"
        );
        let found = scan_patch(patch).unwrap().findings;
        assert_eq!(found.len(), 2, "{found:?}");
        assert_eq!(
            (found[0].path.as_str(), found[0].line),
            ("config/deploy.env", 2),
            "{found:?}"
        );
        assert_eq!(
            (found[1].path.as_str(), found[1].line, found[1].kind.as_str()),
            ("src/config.rs", 22, "Token")
        );
    }
}
