//! Publish the switch and all compiled rules together. Readers hold an Arc,
//! never the settings lock, while scanning Git output.
use regex::{Regex, RegexBuilder, RegexSet, RegexSetBuilder};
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
    InvalidToggle,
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

pub const MAX_SECRET_PATTERNS: usize = 256;
pub const MAX_SECRET_PATTERN_BYTES: usize = 2048;
const REGEX_LIMIT: usize = 256 * 1024;
const MAX_WILDCARDS: usize = 64;

// Use a combined automaton for the common no-match case. A collection of
// individually valid expressions can exceed its cap: fall back to those
// expressions without weakening either detection or masking.
#[derive(Default)]
pub(super) struct OwnRules {
    rules: Vec<OwnRule>,
    texts: Option<RegexSet>,
    names: Option<RegexSet>,
    pub(super) has_names: bool,
}

impl From<Vec<OwnRule>> for OwnRules {
    fn from(rules: Vec<OwnRule>) -> Self {
        let combined = |names: bool| {
            let patterns: Vec<_> = rules
                .iter()
                .filter_map(|rule| match rule {
                    OwnRule::Name { name, .. } if names => Some(name.as_str()),
                    OwnRule::Text { text, .. } if !names => Some(text.as_str()),
                    _ => None,
                })
                .collect();
            if patterns.len() < 2 {
                return None;
            }
            RegexSetBuilder::new(patterns)
                .case_insensitive(names)
                .size_limit(2 * 1024 * 1024)
                .dfa_size_limit(REGEX_LIMIT)
                .build()
                .ok()
        };
        Self {
            texts: combined(false),
            names: combined(true),
            has_names: rules.iter().any(|rule| matches!(rule, OwnRule::Name { .. })),
            rules,
        }
    }
}

impl OwnRules {
    pub(super) fn texts(&self, line: &str) -> impl Iterator<Item = (&Regex, &str)> {
        let mut candidates = None;
        let mut rules = self.rules.as_slice();
        if let Some(set) = &self.texts {
            if set.is_match(line) {
                candidates = Some(set.matches(line));
            } else {
                rules = &[];
            }
        }
        rules
            .iter()
            .filter_map(|rule| match rule {
                OwnRule::Text { text, label } => Some((text, label.as_str())),
                _ => None,
            })
            .enumerate()
            .filter_map(move |(i, rule)| candidates.as_ref().is_none_or(|m| m.matched(i)).then_some(rule))
    }

    pub(super) fn name(&self, key: &str) -> Option<&str> {
        if !self.has_names {
            return None;
        }
        let bare = key.rsplit_once('.').map(|(_, suffix)| suffix);
        if let Some(set) = &self.names
            && !set.is_match(key)
            && !bare.is_some_and(|s| set.is_match(s))
        {
            return None;
        }
        self.rules.iter().find_map(|rule| match rule {
            OwnRule::Name { name, label } if name.is_match(key) || bare.is_some_and(|s| name.is_match(s)) => {
                Some(label.as_str())
            }
            _ => None,
        })
    }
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
    pub(super) own: Arc<OwnRules>,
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

// A publication or a closing editor invalidates in-flight validation too.
static PREVIEW: RwLock<(u64, Option<Arc<Preview>>)> = RwLock::new((0, None));

// Match String.trim() in both settings editors, including BOM and excluding NEL.
fn normalized_text(pattern: &str) -> &str {
    pattern.trim_matches(|c: char| c == '\u{feff}' || c != '\u{85}' && c.is_whitespace())
}

impl RuleSet {
    fn build<'a>(patterns: &[SecretPattern], previous: impl IntoIterator<Item = &'a Self>) -> Self {
        let mut problem = None;
        let reusable = previous
            .into_iter()
            .flat_map(|set| set.patterns.iter().zip(set.own.rules.iter()))
            .map(|(pattern, rule)| ((pattern.kind, pattern.pattern.as_str()), rule))
            .collect::<std::collections::HashMap<_, _>>();
        let mut own = Vec::new();
        let mut normalized = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for (index, pattern) in patterns.iter().enumerate() {
            if index == MAX_SECRET_PATTERNS {
                problem.get_or_insert(PatternProblem {
                    index,
                    reason: PatternIssue::Invalid,
                });
                break;
            }
            if pattern.pattern.len() > MAX_SECRET_PATTERN_BYTES {
                problem.get_or_insert(PatternProblem {
                    index,
                    reason: PatternIssue::Invalid,
                });
                continue;
            }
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
            own: Arc::new(own.into()),
        }
    }

    fn prepare(patterns: &[SecretPattern]) -> Self {
        let current = rules_snapshot();
        if current.problem.is_none() && current.patterns.as_ref() == patterns {
            return (*current).clone();
        }
        let (generation, cached) = PREVIEW.read().expect("secret preview lock").clone();
        if let Some(previous) = &cached
            && previous.input.as_ref() == patterns
        {
            return previous.rules.clone();
        }
        // Build outside both locks. A late preview can at worst cause a cache miss.
        let previous = cached.as_ref().map(|preview| &preview.rules);
        let prepared = Self::build(patterns, std::iter::once(current.as_ref()).chain(previous));
        if patterns.len() > MAX_SECRET_PATTERNS || patterns.iter().any(|p| p.pattern.len() > MAX_SECRET_PATTERN_BYTES) {
            return prepared;
        }
        let input = if prepared.patterns.as_ref() == patterns {
            prepared.patterns.clone()
        } else {
            patterns.into()
        };
        let mut preview = PREVIEW.write().expect("secret preview lock");
        if preview.0 == generation {
            preview.1 = Some(Arc::new(Preview {
                input,
                rules: prepared.clone(),
            }));
        }
        prepared
    }

    fn publish(mut self) -> u64 {
        let mut current = CURRENT.write().expect("secret patterns lock");
        if let Some(problem) = self.problem
            && problem.reason != PatternIssue::InvalidToggle
        {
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
                    .rules
                    .iter()
                    .map(OwnRule::label)
                    .eq(self.own.rules.iter().map(OwnRule::label)))
        {
            return current.revision;
        }
        self.revision = current.revision + 1;
        let revision = self.revision;
        *current = Arc::new(self);
        drop(current);
        crate::perform::expire_older_approvals(revision);
        revision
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
    PreparedPolicy::new(enabled, patterns, problem).publish();
}

/// Invalidate pending compiles and report whether a cached draft was released.
pub fn clear_secret_preview() -> bool {
    let old = {
        let mut preview = PREVIEW.write().expect("secret preview lock");
        preview.0 = preview.0.wrapping_add(1);
        preview.1.take()
    };
    old.is_some()
}

/// Prepare outside the application's settings lock. Only publication changes
/// the rules seen by scans and console redaction.
#[derive(Clone)]
pub struct PreparedPolicy(RuleSet);

impl PreparedPolicy {
    pub fn new(enabled: bool, patterns: &[SecretPattern], problem: Option<PatternProblem>) -> Self {
        let mut next = RuleSet::prepare(patterns);
        next.enabled = enabled;
        if let Some(problem) = problem
            && next
                .problem
                .is_none_or(|issue| problem.reason != PatternIssue::InvalidToggle && problem.index <= issue.index)
        {
            next.problem = Some(problem);
        }
        Self(next)
    }

    pub fn problem(&self) -> Option<PatternProblem> {
        self.0.problem
    }

    pub fn publish(&self) -> u64 {
        let revision = self.0.clone().publish();
        clear_secret_preview();
        revision
    }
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
    if text.is_empty() || pattern.pattern.len() > MAX_SECRET_PATTERN_BYTES {
        return None;
    }
    #[cfg(test)]
    COMPILES.set(COMPILES.get() + 1);
    let label = label(index, pattern.kind);
    match pattern.kind {
        PatternKind::Name => {
            if text.matches('*').count() > MAX_WILDCARDS {
                return None;
            }
            let glob = text.split('*').map(regex::escape).collect::<Vec<_>>().join(".*");
            let name = RegexBuilder::new(&format!("^{glob}$"))
                .case_insensitive(true)
                .size_limit(REGEX_LIMIT)
                .dfa_size_limit(REGEX_LIMIT)
                .build()
                .ok()?;
            Some(OwnRule::Name { name, label })
        }
        PatternKind::Text => Some(OwnRule::Text {
            text: RegexBuilder::new(text)
                .size_limit(REGEX_LIMIT)
                .dfa_size_limit(REGEX_LIMIT)
                .build()
                .ok()?,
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
    clear_secret_preview();
    assert!(PREVIEW.read().unwrap().1.is_none());
    let toggle = PatternProblem {
        index: 0,
        reason: PatternIssue::InvalidToggle,
    };
    list[1].pattern = "(".into();
    assert_eq!(
        PreparedPolicy::new(true, &list, Some(toggle)).problem().unwrap().index,
        1
    );
    let malformed = PatternProblem {
        index: 1,
        reason: PatternIssue::Invalid,
    };
    list[1].pattern.clear();
    assert_eq!(
        PreparedPolicy::new(true, &list, Some(malformed)).problem(),
        Some(malformed)
    );
    clear_secret_preview();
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

#[test]
fn bounded_compilation_reports_the_offending_row() {
    let pattern = |kind, pattern: String| SecretPattern { kind, pattern };
    for bad in [
        pattern(PatternKind::Name, "*".repeat(MAX_WILDCARDS + 1)),
        pattern(PatternKind::Text, "a".repeat(MAX_SECRET_PATTERN_BYTES + 1)),
        pattern(PatternKind::Text, r"\w{10000}".into()),
    ] {
        let rules = RuleSet::build(&[pattern(PatternKind::Text, "first".into()), bad], []);
        assert_eq!(
            rules.problem,
            Some(PatternProblem {
                index: 1,
                reason: PatternIssue::Invalid
            })
        );
    }
    let list: Vec<_> = (0..=MAX_SECRET_PATTERNS)
        .map(|i| pattern(PatternKind::Text, format!("item{i}")))
        .collect();
    assert_eq!(RuleSet::build(&list, []).problem.unwrap().index, MAX_SECRET_PATTERNS);
}

#[test]
fn text_set_indices_skip_interleaved_name_rules() {
    let patterns = [
        (PatternKind::Name, "first"),
        (PatternKind::Text, "alpha"),
        (PatternKind::Name, "middle"),
        (PatternKind::Text, "omega"),
    ]
    .map(|(kind, pattern)| SecretPattern {
        kind,
        pattern: pattern.into(),
    });
    let rules = RuleSet::build(&patterns, []);
    assert!(rules.own.texts.is_some());
    for (line, expected) in [("alpha", "Custom text rule 2"), ("omega", "Custom text rule 4")] {
        assert_eq!(rules.check_line(line, None).unwrap().0, expected);
    }
    assert!(rules.check_line("first middle", None).is_none());
}

#[test]
fn oversized_text_set_falls_back_to_individually_valid_rules() {
    let patterns = (0..64)
        .map(|i| SecretPattern {
            kind: PatternKind::Text,
            pattern: format!("item{i}_[a-z]{{2000}}"),
        })
        .collect::<Vec<_>>();
    let rules = RuleSet::build(&patterns, []);
    assert!(rules.problem.is_none());
    assert!(rules.own.texts.is_none());
    assert_eq!(
        rules
            .check_line(&format!("item63_{}", "z".repeat(2000)), None)
            .unwrap()
            .0,
        "Custom text rule 64"
    );
}
