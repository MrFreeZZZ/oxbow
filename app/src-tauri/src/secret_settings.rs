//! Translate settings into a single core policy without leaking a pattern through errors.
use oxbow_core::secrets::{self, PatternIssue, PatternKind, PatternProblem, SecretPattern};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{CommandResult, settings::Settings};

pub(super) const PATTERNS: &str = "oxbow.secrets.patterns";
const ENABLED: &str = "oxbow.commit.checkSecrets";
const UNREADABLE: PatternProblem = PatternProblem {
    index: 0,
    reason: PatternIssue::Unreadable,
};

/// Keep list positions even if one entry cannot be deserialized. The compiler skips
/// empty entries, so valid rules after the broken one can still mask their matches.
pub(super) fn decode(value: &Value) -> (Vec<SecretPattern>, Option<PatternProblem>) {
    let invalid = |index| PatternProblem {
        index,
        reason: PatternIssue::Invalid,
    };
    let Some(list) = value.as_array() else {
        return (Vec::new(), Some(invalid(0)));
    };
    let mut malformed = None;
    let patterns = list
        .iter()
        .enumerate()
        .map(|(index, item)| {
            // Serde also accepts positional structs and externally tagged
            // unit variants. The settings editor requires an object and a string kind.
            if item.get("kind").is_some_and(Value::is_string)
                && let Ok(pattern) = SecretPattern::deserialize(item)
            {
                return pattern;
            }
            malformed.get_or_insert(invalid(index));
            SecretPattern {
                kind: PatternKind::Text,
                pattern: String::new(),
            }
        })
        .collect::<Vec<_>>();
    let problem = secrets::validate_secret_patterns(&patterns)
        .err()
        .map(|error| malformed.filter(|bad| bad.index == error.index).unwrap_or(error));
    (patterns, problem)
}

pub(crate) fn validate_secret_settings(values: &Settings) -> CommandResult<()> {
    if values.get(ENABLED).is_some_and(|value| !value.is_boolean()) {
        return Err("The secret check must be on or off.".into());
    }
    if let Some(problem) = values.get(PATTERNS).and_then(|value| decode(value).1) {
        let reason = match problem.reason {
            PatternIssue::Empty => "is empty",
            PatternIssue::Duplicate => "is a duplicate",
            PatternIssue::Invalid | PatternIssue::Unreadable => "is invalid",
        };
        return Err(format!("Secret pattern {} {reason}.", problem.index + 1));
    }
    Ok(())
}

#[derive(Default, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SecretStatus {
    pub(super) secret_rules_revision: u64,
    pub(super) secret_patterns_problem: Option<PatternProblem>,
}

#[derive(Default)]
pub(super) struct SecretSettings {
    patterns: Option<Value>,
    enabled: Option<Value>,
    unreadable: bool,
    pub(super) status: SecretStatus,
}

impl SecretSettings {
    /// Called only after a read or a successful write, serialized by settings_writes.
    pub(super) fn update(&mut self, values: &Settings, unreadable: bool) -> bool {
        if self.unreadable == unreadable
            && (unreadable
                || (self.patterns.as_ref() == values.get(PATTERNS) && self.enabled.as_ref() == values.get(ENABLED)))
        {
            return false;
        }
        self.unreadable = unreadable;
        let (patterns, mut problem) = if unreadable {
            (Vec::new(), Some(UNREADABLE))
        } else {
            self.patterns = values.get(PATTERNS).cloned();
            self.enabled = values.get(ENABLED).cloned();
            self.patterns.as_ref().map(decode).unwrap_or_default()
        };
        if self.enabled.as_ref().is_some_and(|value| !value.is_boolean()) {
            problem = Some(UNREADABLE);
        }
        let enabled = unreadable || self.enabled.as_ref().and_then(Value::as_bool).unwrap_or(true);
        secrets::set_secret_policy(enabled, &patterns, problem);
        self.status = SecretStatus {
            secret_rules_revision: secrets::secret_rules_revision(),
            secret_patterns_problem: problem,
        };
        true
    }

    #[cfg(test)]
    pub(super) fn expected(&self) -> ExpectedPatterns {
        ExpectedPatterns {
            revision: self.status.secret_rules_revision,
            patterns: self.patterns.clone().unwrap_or_else(|| Value::Array(Vec::new())),
        }
    }
}

#[derive(Deserialize)]
pub(crate) struct ExpectedPatterns {
    revision: u64,
    patterns: Value,
}

impl ExpectedPatterns {
    pub(super) fn check(expected: Option<&Self>, previous: Option<&Value>) -> CommandResult<()> {
        if let Some(expected) = expected
            && expected.revision == secrets::secret_rules_revision()
            && previous.map_or_else(
                || expected.patterns.as_array().is_some_and(Vec::is_empty),
                |previous| previous == &expected.patterns,
            )
        {
            Ok(())
        } else {
            Err("Secret patterns changed. Reload the settings and review your edit before saving again.".into())
        }
    }
}

#[cfg(test)]
mod secret_policy_tests {
    use super::super::*;
    use serde_json::json;

    fn text(pattern: &str) -> Value {
        json!({"kind":"text","pattern":pattern})
    }

    #[test]
    fn positional_patterns_are_not_json_objects() {
        let _lock = POLICY_TEST.lock().unwrap();
        let session = Session::default();
        for item in [json!(["text", "abc"]), json!({"kind":{"text":null},"pattern":"abc"})] {
            let patterns = json!([item]);
            let values = settings::Settings::from_iter([(PATTERNS.into(), patterns.clone())]);
            let issue = tauri::async_runtime::block_on(validate_secret_patterns(patterns)).unwrap();
            assert_eq!(issue.unwrap().reason, oxbow_core::secrets::PatternIssue::Invalid);
            assert!(validated_settings_text(&serde_json::to_string(&values).unwrap()).is_err());
            let snapshot = settings_snapshot(&session, Ok(values)).0;
            assert_eq!(snapshot.secrets.secret_patterns_problem, issue);
            assert_eq!(oxbow_core::console::mask("abc"), "abc");
        }
        settings_snapshot(&session, Ok(settings::Settings::new()));
    }

    #[test]
    fn external_edits_refresh_partial_masks_until_a_valid_list_is_loaded() {
        let _lock = POLICY_TEST.lock().unwrap();
        let dir = oxbow_core::cli::private_temp_folder("oxbow-secret-partial-").unwrap();
        let file = dir.path().join("settings.json");
        let session = Session::default();
        let edit = |patterns| {
            settings::write(&file, &settings::Settings::from_iter([(PATTERNS.into(), patterns)])).unwrap();
            let (snapshot, _, publish) = settings_snapshot(&session, settings::read(&file));
            assert!(publish);
            snapshot.secrets
        };
        let mut revision = oxbow_core::secrets::secret_rules_revision();
        let mut previous = "never";
        for mask in ["first", "second", "third"] {
            let status = edit(json!([text(mask), text("[")]));
            assert_eq!(status.secret_patterns_problem.unwrap().index, 1);
            assert!(status.secret_rules_revision > revision);
            revision = status.secret_rules_revision;
            assert_ne!(oxbow_core::console::mask(mask), mask);
            assert_eq!(oxbow_core::console::mask(previous), previous);
            previous = mask;
        }
        assert!(edit(json!([text("good")])).secret_patterns_problem.is_none());
        for mask in ["fourth", "fifth"] {
            assert!(edit(json!([text(mask), text("[")])).secret_patterns_problem.is_some());
            assert_ne!(oxbow_core::console::mask("good"), "good");
            assert_eq!(oxbow_core::console::mask(mask), mask);
        }
        edit(json!([]));
    }

    #[test]
    fn invalid_patterns_are_rejected_before_any_write() {
        let _lock = POLICY_TEST.lock().unwrap();
        let dir = oxbow_core::cli::private_temp_folder("oxbow-secret-setting-").unwrap();
        let file = dir.path().join("settings.json");
        let invalid = json!([text("first"), text("unused(?=value)"), text("last")]);
        let valid = json!([text("first")]);
        tauri::async_runtime::block_on(async {
            assert!(validate_secret_patterns(valid.clone()).await.unwrap().is_none());
            assert_eq!(
                validate_secret_patterns(invalid.clone()).await.unwrap().unwrap().index,
                1
            );
        });
        let original = settings::Settings::from_iter([(PATTERNS.into(), valid)]);
        settings::write(&file, &original).unwrap();
        let session = Session::default();
        let current = settings_snapshot(&session, Ok(original.clone())).0;
        let revision = current.secrets.secret_rules_revision;
        let expected = || session.settings.lock().unwrap().secrets.expected();
        let submit = |value| prepare_setting_change(&file, PATTERNS, setting_edit(true, value, Some(expected())));
        // The text submitted after preview may differ. The write must validate the exact new list.
        let preview = json!([text("new-mask")]);
        assert!(
            tauri::async_runtime::block_on(validate_secret_patterns(preview.clone()))
                .unwrap()
                .is_none()
        );
        let proposed = submit(invalid.clone());
        let error = proposed.err().expect("invalid regex saved");
        assert!(error.contains('2') && !error.contains("unused"));
        assert_eq!(settings::read(&file).unwrap(), original);
        assert!(submit(json!([["text", "abc"]])).is_err());
        assert_eq!(session.settings.lock().unwrap().revision, current.revision);
        let next = submit(preview).unwrap();
        std::fs::create_dir(dir.path().join("settings.json.new")).unwrap();
        assert!(stage_change(&file, &next.values, next.base.as_deref()).is_err());
        std::fs::remove_dir(dir.path().join("settings.json.new")).unwrap();
        assert_eq!(settings::read(&file).unwrap(), original);
        assert_eq!(oxbow_core::secrets::secret_rules_revision(), revision);
        assert_ne!(oxbow_core::console::mask("first"), "first");
        assert_eq!(oxbow_core::console::mask("new-mask"), "new-mask");

        let broken = settings::Settings::from_iter([(PATTERNS.into(), invalid)]);
        assert!(validated_settings_text(&serde_json::to_string(&broken).unwrap()).is_err());
        assert!(validated_settings_text(&serde_json::to_string(&original).unwrap()).is_ok());
        settings::write(&file, &broken).unwrap();
        for key in ["unrelated", DETECT_SYSTEM] {
            assert!(prepare_setting_change(&file, key, |_| Ok(json!(false))).is_err());
        }
        let keys = RESET_GROUPS[0].iter().map(|key| (*key).to_owned()).collect::<Vec<_>>();
        assert!(reset_group_file(&file, &keys).is_err());
        assert_eq!(settings::read(&file).unwrap(), broken);
        let reset = prepare_setting_change(&file, PATTERNS, |_| Ok(Value::Null)).unwrap();
        assert!(reset.values.is_empty());
        assert_eq!(oxbow_core::secrets::secret_rules_revision(), revision);
        settings_snapshot(&session, Ok(reset.values));
    }

    #[test]
    fn late_external_rules_survive_an_unrelated_change() {
        let dir = oxbow_core::cli::private_temp_folder("oxbow-secret-late-").unwrap();
        let file = dir.path().join("settings.json");
        let external = settings::Settings::from_iter([(PATTERNS.into(), json!([text("late")]))]);
        let result = prepare_setting_change(&file, DETECT_SYSTEM, |_| {
            settings::write(&file, &external)?;
            Ok(json!(false))
        });
        assert!(result.is_err());
        assert_eq!(settings::read(&file).unwrap(), external);
    }

    #[test]
    fn concurrent_pattern_edits_do_not_lose_rules() {
        let _lock = POLICY_TEST.lock().unwrap();
        assert!(ExpectedPatterns::check(None, None).is_err());
        for (one, two) in [("alpha", "beta"), ("beta", "alpha")] {
            let dir = oxbow_core::cli::private_temp_folder("oxbow-secret-edit-").unwrap();
            let file = dir.path().join("settings.json");
            let session = Session::default();
            let expected = || session.settings.lock().unwrap().secrets.expected();
            let save = |base: ExpectedPatterns, value| -> CommandResult<()> {
                let change = prepare_setting_change(&file, PATTERNS, setting_edit(true, value, Some(base)))?;
                stage_change(&file, &change.values, change.base.as_deref())?
                    .commit()
                    .map_err(settings::write_problem)?;
                record_settings_changes(&session, &change.values, |key| key == PATTERNS);
                Ok(())
            };
            // The core policy is shared across windows and test sessions.
            let mut first = settings::Settings::from_iter([(PATTERNS.into(), json!([]))]);
            settings::write(&file, &first).unwrap();
            settings_snapshot(&session, Ok(first.clone()));
            let stale = expected();
            save(expected(), json!([text(one)])).unwrap();
            let conflict = save(stale, json!([text(two)])).unwrap_err();
            assert!(conflict.starts_with("Secret patterns changed."));
            assert_eq!(settings::read(&file).unwrap()[PATTERNS], json!([text(one)]));
            let original = expected();
            first = settings::read(&file).unwrap();
            first.insert("other".into(), json!(true));
            settings::write(&file, &first).unwrap();
            let revision = oxbow_core::secrets::secret_rules_revision();
            let (_, _, replaced, status) = record_settings_changes(&session, &first, |key| key == "other");
            assert!(!replaced);
            assert_eq!(status.secret_rules_revision, revision);
            save(original, json!([text(one), text(two)])).unwrap();
            for sample in [one, two] {
                assert_ne!(oxbow_core::console::mask(sample), sample);
            }
            let stale = expected();
            first.insert(PATTERNS.into(), json!([text(two), text(one)]));
            settings::write(&file, &first).unwrap();
            assert!(save(stale, json!([text(two)])).is_err());
            settings_snapshot(&session, Ok(first.clone()));
            let stale = expected();
            save(expected(), Value::Null).unwrap();
            assert!(save(stale, json!([text(one)])).is_err());
            let stale = expected();
            save(expected(), json!([text(one)])).unwrap();
            save(expected(), Value::Null).unwrap();
            assert!(save(stale, json!([text(two)])).is_err());
            assert_eq!(settings::read(&file).unwrap()["other"], true);
        }
    }

    #[test]
    fn snapshots_follow_external_patterns_and_recovery() {
        let _lock = POLICY_TEST.lock().unwrap();
        let dir = oxbow_core::cli::private_temp_folder("oxbow-secret-read-").unwrap();
        let file = dir.path().join("settings.json");
        let session = Session::default();
        let read = || settings_snapshot(&session, settings::read(&file));
        let before = read().0;
        std::fs::write(&file, "{malformed").unwrap();
        let startup = read().0;
        let status = serde_json::to_value(&startup).unwrap();
        assert_eq!(status["secretPatternsProblem"]["reason"], "unreadable");
        assert!(startup.problem.is_some());
        settings::write(&file, &settings::Settings::new()).unwrap();
        assert!(read().0.secrets.secret_patterns_problem.is_none());
        let malformed = json!([text("first"), {"kind":"unknown"}, text("last")]);
        settings::write(&file, &settings::Settings::from_iter([(PATTERNS.into(), malformed)])).unwrap();
        let partial = serde_json::to_value(read().0).unwrap();
        assert_eq!(partial["secretPatternsProblem"], json!({"index":1, "reason":"invalid"}));
        for sample in ["first", "last"] {
            assert_ne!(oxbow_core::console::mask(sample), sample);
        }
        let mut valid = settings::Settings::from_iter([(PATTERNS.into(), json!([text("first")]))]);
        settings::write(&file, &valid).unwrap();
        let (first, _, publish) = read();
        assert!(publish && first.revision > before.revision);
        let (second, _, publish) = read();
        assert!(!publish);
        assert_eq!(
            serde_json::to_value(&first).unwrap(),
            serde_json::to_value(&second).unwrap()
        );
        assert!(first.secrets.secret_patterns_problem.is_none());
        assert_eq!(
            first.secrets.secret_rules_revision,
            oxbow_core::secrets::secret_rules_revision()
        );
        valid.insert("oxbow.commit.checkSecrets".into(), json!(false));
        settings::write(&file, &valid).unwrap();
        let (disabled, _, publish) = read();
        assert!(publish && disabled.secrets.secret_rules_revision > first.secrets.secret_rules_revision);
        std::fs::write(&file, "{malformed").unwrap();
        let (broken, _, publish) = read();
        assert!(publish && broken.problem.is_some());
        assert_ne!(oxbow_core::console::mask("first"), "first");
        assert!(!read().2);
        settings::write(&file, &settings::Settings::new()).unwrap();
        assert!(read().2);
    }
}
