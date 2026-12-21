//! Read-only comparisons of two immutable blobs. No patch or source coordinates leave this module.
use crate::{DiffContext, Error, Hunk, Repo, Result, Source, commit::diff_text_within};
use regex::{Regex, RegexBuilder};
use serde::Deserialize;
mod json;
mod sample;
use std::sync::LazyLock;
use std::sync::atomic::{AtomicBool, Ordering};

static TIMESTAMP: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(concat!(
        r"\b[0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])",
        r"T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](?:\.[0-9]{1,9})?",
        r"(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])\b"
    ))
    .unwrap()
});
static UUID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b").unwrap());
const LIMIT: usize = 2 * 1024 * 1024;
const MAX_LINES: usize = 50_000;

#[derive(Deserialize)]
pub struct Rule {
    pub pattern: String,
    pub replacement: String,
}

#[derive(Deserialize, Default)]
pub struct Filters {
    pub json: bool,
    #[serde(default)]
    pub embedded: bool,
    #[serde(default)]
    pub expect_json: bool,
    #[serde(default)]
    pub ignore_whitespace: bool,
    pub timestamps: bool,
    pub uuids: bool,
    pub rules: Vec<Rule>,
    pub whole: bool,
    pub original: bool,
}

fn check(stop: &AtomicBool) -> Result<()> {
    if stop.load(Ordering::Relaxed) {
        Err(Error::Cancelled)
    } else {
        Ok(())
    }
}

fn large() -> Error {
    Error::Git("Text filter limit exceeded. Try a smaller file or a narrower pattern.".into())
}

fn append(out: &mut String, text: &str) -> Result<()> {
    if out.len() + text.len() > LIMIT {
        return Err(large());
    }
    out.push_str(text);
    Ok(())
}

struct Replacement {
    re: Regex,
    text: String,
}

impl Rule {
    fn compile(&self) -> Result<Replacement> {
        if self.pattern.len() > 512 || self.replacement.len() > 256 || self.replacement.contains(['\n', '\r', '\0']) {
            return Err(large());
        }
        let re = RegexBuilder::new(&self.pattern)
            .size_limit(512 * 1024)
            .dfa_size_limit(512 * 1024)
            .build()
            .map_err(|e| Error::Git(e.to_string()))?;
        if regex_syntax::parse(&self.pattern)
            .map_err(|e| Error::Git(e.to_string()))?
            .properties()
            .minimum_len()
            == Some(0)
        {
            return Err(Error::Git("Pattern must consume text.".into()));
        }
        Ok(Replacement {
            re,
            text: if self.replacement.is_empty() {
                "[…]".into()
            } else {
                self.replacement.clone()
            },
        })
    }

    pub fn preview(&self, sample: Option<String>) -> Result<(String, String)> {
        let rule = self.compile()?;
        let sample = sample.unwrap_or_else(|| sample::generate(&rule.re).unwrap_or_default());
        if sample.len() > 4096 {
            return Err(large());
        }
        let result = rule
            .apply(&sample, &AtomicBool::new(false))?
            .unwrap_or_else(|| sample.clone());
        Ok((sample, result))
    }
}

impl Replacement {
    fn apply(&self, input: &str, stop: &AtomicBool) -> Result<Option<String>> {
        let mut out = String::new();
        // Bound repeated searches, even if a greedy alternative scans the rest of each line.
        let mut work = 32 * LIMIT;
        let mut start = 0;
        let mut copied = 0;
        for line in input.split_inclusive('\n') {
            check(stop)?;
            let body = line
                .strip_suffix("\r\n")
                .or_else(|| line.strip_suffix('\n'))
                .unwrap_or(line);
            let mut last = 0;
            for m in self.re.find_iter(body) {
                check(stop)?;
                work = work.checked_sub(body.len() - last + 1).ok_or_else(large)?;
                if m.is_empty() {
                    return Err(Error::Git("Pattern matched empty text.".into()));
                }
                append(&mut out, &input[copied..start + m.start()])?;
                append(&mut out, &self.text)?;
                last = m.end();
                copied = start + last;
            }
            start += line.len();
        }
        if copied == 0 {
            return Ok(None);
        }
        append(&mut out, &input[copied..])?;
        Ok(Some(out))
    }
}

impl Filters {
    fn replacements(&self) -> Result<Vec<Replacement>> {
        if self.rules.len() > 16 {
            return Err(large());
        }
        let mut rules = Vec::new();
        if self.timestamps {
            rules.push(Replacement {
                re: TIMESTAMP.clone(),
                text: "⟨time⟩".into(),
            });
        }
        if self.uuids {
            rules.push(Replacement {
                re: UUID.clone(),
                text: "⟨uuid⟩".into(),
            });
        }
        for rule in &self.rules {
            rules.push(rule.compile()?)
        }
        Ok(rules)
    }

    fn transform(&self, mut input: String, rules: &[Replacement], stop: &AtomicBool) -> Result<(String, bool)> {
        check(stop)?;
        if input.len() > LIMIT || input.contains('\0') {
            return Err(large());
        }
        if input.lines().count() > MAX_LINES {
            return Err(large());
        }
        let mut matched = false;
        for rule in rules {
            if let Some(output) = rule.apply(&input, stop)? {
                matched = true;
                input = output;
            }
        }
        Ok((input, matched))
    }
}

#[derive(serde::Serialize)]
pub struct FilteredDiff {
    pub hunks: Vec<Hunk>,
    pub unchanged: bool,
    /// Before-side length for the last folded run. The original blob has different coordinates.
    pub total: usize,
}

impl Repo {
    pub fn filtered_diff(&self, sources: [Source; 2], filters: Filters, stop: &AtomicBool) -> Result<FilteredDiff> {
        let _snapshots = self.pin_comparison_sources(&sources);
        let rules = filters.replacements()?;
        let read = |source: &Source| {
            check(stop)?;
            if !matches!(source, Source::Blob { .. }) {
                return Err(Error::Git("Two committed versions required.".into()));
            }
            let bytes = self.read_pinned_source(source, LIMIT as u64)?;
            let text = String::from_utf8(bytes).map_err(|_| Error::Git("UTF-8 text required.".into()))?;
            if text.contains('\0') || text.lines().count() > MAX_LINES {
                return Err(large());
            }
            Ok(text)
        };
        let mut pair = [read(&sources[0])?, read(&sources[1])?];
        let normalized = json::normalize(&mut pair, &filters, stop)?;
        let [before, after] = pair;
        let (before, left) = filters.transform(before, &rules, stop)?;
        let (after, right) = filters.transform(after, &rules, stop)?;
        if !filters.original && !filters.ignore_whitespace && !normalized && !left && !right {
            return Ok(FilteredDiff {
                hunks: vec![],
                total: 0,
                unchanged: true,
            });
        }
        check(stop)?;
        let opts = self.diff_options();
        let context = if filters.whole {
            DiffContext::WholeFile
        } else {
            DiffContext::Lines(opts.context_lines)
        };
        let budget = if opts.max_lines == 0 {
            MAX_LINES
        } else {
            MAX_LINES.min(opts.max_lines as usize)
        };
        let hunks = diff_text_within(
            &before,
            &after,
            context,
            true,
            filters.ignore_whitespace && !normalized && !filters.original,
            budget,
        )
        .map_err(|_| large())?;
        check(stop)?;
        Ok(FilteredDiff {
            hunks,
            unchanged: false,
            total: before.lines().count(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn normalize(s: &str) -> Result<String> {
        let mut pair = [s.to_owned(), s.to_owned()];
        json::normalize(
            &mut pair,
            &Filters {
                json: true,
                expect_json: true,
                ..Default::default()
            },
            &AtomicBool::new(false),
        )?;
        Ok(pair[0].clone())
    }
    #[test]
    fn json_is_lossless_and_ordered() {
        let a = normalize(r#"{"z":[{"y":true,"x":null},2],"a":9007199254740993}"#).unwrap();
        assert_eq!(
            a,
            normalize(r#" { "a":9007199254740993,"z":[{"x":null,"y":true},2]}"#).unwrap()
        );
        assert_ne!(a, normalize(&a.replace("993", "992")).unwrap());
        assert_ne!(normalize("[1,2]").unwrap(), normalize("[2,1]").unwrap());
        for raw in ["1.2345678901234567890123456789", "1e+400", r#""a  b""#, r#""1""#] {
            assert_eq!(normalize(raw).unwrap(), raw)
        }
        for bad in [
            r#"{"a":{"x":1,"\u0078":2}}"#,
            "[1,]",
            "{}{}",
            "/*comment*/{}",
            "{\"a\":",
            &format!("{}0{}", "[".repeat(65), "]".repeat(65)),
        ] {
            assert!(normalize(bad).is_err(), "{bad}")
        }
    }
    #[test]
    fn masks_keep_boundaries_and_endings() {
        let f = Filters {
            timestamps: true,
            uuids: true,
            ..Default::default()
        };
        let input = "2026-12-18T10:20:30.123+03:00 id=123e4567-e89b-12d3-a456-426614174000 status=paid\r\nx2026-12-18T10:20:30Z 123e4567-e89b-12d3-a456-426614174000x";
        let rules = f.replacements().unwrap();
        assert_eq!(
            f.transform(input.into(), &rules, &AtomicBool::new(false)).unwrap().0,
            format!("⟨time⟩ id=⟨uuid⟩ status=paid\r\n{}", input.split_once('\n').unwrap().1)
        );
        assert!(f.transform(input.into(), &rules, &AtomicBool::new(true)).is_err());
        let stop = AtomicBool::new(false);
        assert_eq!(
            f.transform("no match".into(), &rules, &stop).unwrap(),
            ("no match".into(), false)
        );
        assert_eq!(
            f.transform("before\r\n2026-12-18T10:20:30Z\nafter".into(), &rules, &stop)
                .unwrap(),
            ("before\r\n⟨time⟩\nafter".into(), true)
        );
    }
    #[test]
    fn bounded_literal_replacements() {
        let rule = |s: &str| Rule {
            pattern: s.into(),
            replacement: "$1".into(),
        };
        for bad in ["[", "a*", r"\b", r"(.)\1"] {
            assert!(rule(bad).preview(Some("ab".into())).is_err())
        }
        assert_eq!(rule(r"\d+").preview(Some("1 2\r\n3".into())).unwrap().1, "$1 $1\r\n$1");
        assert!(
            rule("a")
                .compile()
                .unwrap()
                .apply(&"a".repeat(20000), &AtomicBool::new(false))
                .is_err()
        );
    }
}
