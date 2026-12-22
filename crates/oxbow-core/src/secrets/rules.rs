//! Publish the switch and all compiled rules together. Readers hold an Arc,
//! never the settings lock, while scanning Git output.
use regex::{Regex, RegexBuilder};
use serde::Serialize;
use std::sync::{Arc, LazyLock, RwLock};

use super::{PatternKind, SecretPattern};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PatternIssue {
    Empty,
    Duplicate,
    Invalid,
    Unreadable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct PatternProblem {
    pub index: usize,
    pub reason: PatternIssue,
}

#[derive(Clone)]
pub(super) enum OwnRule {
    Name { name: Regex, label: String },
    Text { text: Regex, label: String },
}

#[derive(Clone)]
pub(crate) struct RuleSet {
    pub enabled: bool,
    pub revision: u64,
    pub problem: Option<PatternProblem>,
    // A cold start may have only the usable rows of a broken list. They are
    // replaceable on the next read, unlike masks from a fully valid policy.
    partial: bool,
    patterns: Arc<[SecretPattern]>,
    pub(super) own: Arc<[OwnRule]>,
}

static CURRENT: LazyLock<RwLock<Arc<RuleSet>>> = LazyLock::new(|| RwLock::new(Arc::new(RuleSet::build(&[], []))));

pub(crate) fn rules_snapshot() -> Arc<RuleSet> {
    CURRENT.read().expect("secret patterns lock").clone()
}

pub fn secret_rules_revision() -> u64 {
    rules_snapshot().revision
}

// The compiled subset is reusable even if validation failed. A cache hit for
// the whole draft requires the original list, including invalid rows.
struct Preview {
    input: Arc<[SecretPattern]>,
    rules: RuleSet,
}

static PREVIEW: RwLock<Option<Arc<Preview>>> = RwLock::new(None);

// Match String.trim() in both settings editors, including BOM and excluding NEL.
fn normalized_text(pattern: &str) -> &str {
    pattern.trim_matches(|c: char| c == '\u{feff}' || c != '\u{85}' && c.is_whitespace())
}

impl RuleSet {
    fn build<'a>(patterns: &[SecretPattern], previous: impl IntoIterator<Item = &'a Self>) -> Self {
        let mut problem = None;
        let reusable = previous
            .into_iter()
            .flat_map(|set| set.patterns.iter().zip(set.own.iter()))
            .map(|(pattern, rule)| ((pattern.kind, pattern.pattern.as_str()), rule))
            .collect::<std::collections::HashMap<_, _>>();
        let mut own = Vec::new();
        let mut normalized = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for (index, pattern) in patterns.iter().enumerate() {
            let text = normalized_text(&pattern.pattern);
            let issue = if text.is_empty() {
                PatternIssue::Empty
            } else if !seen.insert((pattern.kind, text)) {
                PatternIssue::Duplicate
            } else if let Some(rule) = reusable
                .get(&(pattern.kind, text))
                .map(|rule| rule.relabeled(index, pattern.kind))
                .or_else(|| compile((index, pattern)))
            {
                own.push(rule);
                normalized.push(SecretPattern {
                    kind: pattern.kind,
                    pattern: text.into(),
                });
                continue;
            } else {
                PatternIssue::Invalid
            };
            problem.get_or_insert(PatternProblem { index, reason: issue });
        }
        Self {
            enabled: true,
            revision: 0,
            problem,
            partial: false,
            patterns: normalized.into(),
            own: own.into(),
        }
    }

    fn prepare(patterns: &[SecretPattern]) -> Self {
        let current = rules_snapshot();
        if current.problem.is_none() && current.patterns.as_ref() == patterns {
            return (*current).clone();
        }
        let cached = PREVIEW.read().expect("secret preview lock").clone();
        if let Some(previous) = &cached
            && previous.input.as_ref() == patterns
        {
            return previous.rules.clone();
        }
        // Build outside both locks. A late preview can at worst cause a cache miss.
        let previous = cached.as_ref().map(|preview| &preview.rules);
        let prepared = Self::build(patterns, std::iter::once(current.as_ref()).chain(previous));
        let input = if prepared.patterns.as_ref() == patterns {
            prepared.patterns.clone()
        } else {
            patterns.into()
        };
        *PREVIEW.write().expect("secret preview lock") = Some(Arc::new(Preview {
            input,
            rules: prepared.clone(),
        }));
        prepared
    }

    fn publish(mut self) {
        let mut current = CURRENT.write().expect("secret patterns lock");
        if let Some(problem) = self.problem {
            let unreadable = problem.reason == PatternIssue::Unreadable && self.patterns.is_empty();
            if !current.patterns.is_empty() && (!current.partial || unreadable) {
                self.patterns.clone_from(&current.patterns);
                self.own = current.own.clone();
                self.partial = current.partial;
            } else {
                self.partial = true;
            }
        }
        if current.enabled == self.enabled
            && current.patterns == self.patterns
            && current.problem == self.problem
            && current.partial == self.partial
            && (!self.partial
                || current
                    .own
                    .iter()
                    .map(OwnRule::label)
                    .eq(self.own.iter().map(OwnRule::label)))
        {
            return;
        }
        self.revision = current.revision + 1;
        *current = Arc::new(self);
        crate::perform::clear_approvals();
    }
}

pub fn validate_secret_patterns(patterns: &[SecretPattern]) -> Result<(), PatternProblem> {
    RuleSet::prepare(patterns).problem.map_or(Ok(()), Err)
}

pub fn set_secrets_check(enabled: bool, patterns: &[SecretPattern]) {
    set_secret_policy(enabled, patterns, None);
}

/// An unreadable settings file has no trustworthy off switch.
pub fn set_secret_policy(enabled: bool, patterns: &[SecretPattern], problem: Option<PatternProblem>) {
    let current = rules_snapshot();
    if current.enabled == enabled && current.problem == problem && current.patterns.as_ref() == patterns {
        return;
    }
    let mut next = RuleSet::prepare(patterns);
    next.enabled = enabled;
    next.problem = problem.or(next.problem);
    next.publish();
}

impl OwnRule {
    fn label(&self) -> &str {
        match self {
            Self::Name { label, .. } | Self::Text { label, .. } => label,
        }
    }

    fn relabeled(&self, index: usize, kind: PatternKind) -> Self {
        let label = label(index, kind);
        match self {
            Self::Name { name, .. } => Self::Name {
                name: name.clone(),
                label,
            },
            Self::Text { text, .. } => Self::Text {
                text: text.clone(),
                label,
            },
        }
    }
}

fn label(index: usize, kind: PatternKind) -> String {
    format!(
        "Custom {} rule {}",
        match kind {
            PatternKind::Name => "name",
            PatternKind::Text => "text",
        },
        index + 1
    )
}

pub(super) fn compile((index, pattern): (usize, &SecretPattern)) -> Option<OwnRule> {
    let text = normalized_text(&pattern.pattern);
    if text.is_empty() {
        return None;
    }
    #[cfg(test)]
    COMPILES.set(COMPILES.get() + 1);
    let label = label(index, pattern.kind);
    match pattern.kind {
        PatternKind::Name => {
            let glob = text.split('*').map(regex::escape).collect::<Vec<_>>().join(".*");
            let name = RegexBuilder::new(&format!("^{glob}$"))
                .case_insensitive(true)
                .build()
                .ok()?;
            Some(OwnRule::Name { name, label })
        }
        PatternKind::Text => Some(OwnRule::Text {
            text: Regex::new(text).ok()?,
            label,
        }),
    }
}

#[cfg(test)]
thread_local! { static COMPILES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }

#[test]
fn editor_whitespace_agrees_with_rust() {
    let pattern = |s: &str| SecretPattern {
        kind: PatternKind::Text,
        pattern: s.into(),
    };
    let invalid = RuleSet::build(&[pattern(" \u{feff}\t")], []);
    assert_eq!(invalid.problem.unwrap().reason, PatternIssue::Empty);
    assert_eq!(normalized_text("\u{feff}ABC\u{85}"), "ABC\u{85}");
}

#[test]
fn editing_one_pattern_compiles_only_that_rule() {
    let mut list: Vec<_> = (0..100)
        .map(|i| SecretPattern {
            kind: PatternKind::Text,
            pattern: format!("sample_{i}_suffix"),
        })
        .collect();
    let original = RuleSet::build(&list, []);
    // A concurrent settings window may have validated a completely different draft.
    let other = RuleSet::build(
        &[SecretPattern {
            kind: PatternKind::Name,
            pattern: "UNRELATED".into(),
        }],
        [],
    );
    list.reverse();
    list[5].pattern = "replacement".into();
    COMPILES.set(0);
    let edited = RuleSet::build(&list, [&original, &other]);
    assert_eq!(COMPILES.get(), 1);
    assert_eq!(
        edited.check_line("sample_99_suffix", None).unwrap().0,
        "Custom text rule 1"
    );
    assert_eq!(edited.check_line("replacement", None).unwrap().0, "Custom text rule 6");
    assert!(edited.check_line("sample_94_suffix", None).is_none());
    list[5].pattern = "(".into();
    assert_eq!(RuleSet::build(&list, [&edited]).problem.unwrap().index, 5);
}

#[test]
fn invalid_preview_reuses_the_valid_entries_without_publishing_them() {
    let mut list: Vec<_> = (0..100)
        .map(|i| SecretPattern {
            kind: PatternKind::Text,
            pattern: format!("draft_{i}_suffix"),
        })
        .collect();
    list.insert(
        2,
        SecretPattern {
            kind: PatternKind::Text,
            pattern: "(".into(),
        },
    );
    COMPILES.set(0);
    assert_eq!(validate_secret_patterns(&list).unwrap_err().index, 2);
    assert_eq!(COMPILES.get(), 101);
    assert_eq!(RuleSet::prepare(&list).problem.unwrap().index, 2);
    assert_eq!(COMPILES.get(), 101);
    list[2].pattern = "[".into();
    assert_eq!(validate_secret_patterns(&list).unwrap_err().index, 2);
    assert_eq!(COMPILES.get(), 102);
    list[2].pattern = "repaired".into();
    validate_secret_patterns(&list).unwrap();
    assert_eq!(COMPILES.get(), 103);
    list[2].pattern = "(".into();
    assert_eq!(validate_secret_patterns(&list).unwrap_err().index, 2);
    list.remove(2);
    validate_secret_patterns(&list).unwrap();
    assert_eq!(COMPILES.get(), 104);
    assert!(rules_snapshot().check_line("draft_3_suffix", None).is_none());
}

#[test]
fn concurrent_patch_scans_keep_their_own_rules() {
    use super::patch::PatchScanner;
    let barrier = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        for (pattern, expected) in [("north", [1, 3]), ("south", [2, 4])] {
            let ready = &barrier;
            scope.spawn(move || {
                let rules = RuleSet::build(
                    &[SecretPattern {
                        kind: PatternKind::Text,
                        pattern: pattern.into(),
                    }],
                    [],
                );
                let mut scanner = PatchScanner::new(&rules);
                let first = scanner
                    .push(b"diff --git a/file b/file\n--- /dev/null\n+++ b/file\n@@ -0,0 +1,4 @@\n+north\n+south\n");
                ready.wait();
                first.unwrap();
                scanner.push(b"+north\n+south\n").unwrap();
                let report = scanner.finish().unwrap();
                assert_eq!(report.findings.iter().map(|f| f.line).collect::<Vec<_>>(), expected);
            });
        }
    });
}
