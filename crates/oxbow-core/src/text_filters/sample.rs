// Generate one short example from the parsed pattern. Verify it with the actual matcher.
// Complex assertions and non-printable patterns can fall back to manual entry.
use regex::Regex;
use regex_syntax::hir::{Class, Hir, HirKind};

pub(super) fn generate(re: &Regex) -> Option<String> {
    let expr = regex_syntax::parse(re.as_str()).ok()?;
    let mut s = String::new();
    emit(&expr, &mut s, &mut 512)?;
    if s.is_empty() || s.chars().any(char::is_control) {
        return None;
    }
    let example = format!("{s} Other diff text");
    if re.find(&example).is_some_and(|m| !m.is_empty() && m.end() <= s.len()) {
        Some(example)
    } else {
        re.is_match(&s).then_some(s)
    }
}

fn emit(expr: &Hir, s: &mut String, budget: &mut usize) -> Option<()> {
    *budget = budget.checked_sub(1)?;
    if s.len() > 256 {
        return None;
    }
    match expr.kind() {
        HirKind::Empty | HirKind::Look(_) => (),
        HirKind::Literal(l) => s.push_str(std::str::from_utf8(&l.0).ok()?),
        HirKind::Class(Class::Unicode(class)) => {
            let ranges = class.ranges();
            let digit = ['1', '7', '2'][s.len() % 3];
            let c = [digit, 'a', 'X', ' ', '_', '-']
                .into_iter()
                .find(|c| ranges.iter().any(|r| (r.start()..=r.end()).contains(c)))
                .unwrap_or(ranges.first()?.start());
            s.push(c);
        }
        HirKind::Class(Class::Bytes(_)) => return None,
        HirKind::Capture(c) => emit(&c.sub, s, budget)?,
        HirKind::Concat(parts) => {
            for part in parts {
                emit(part, s, budget)?
            }
        }
        HirKind::Alternation(parts) => emit(parts.first()?, s, budget)?,
        HirKind::Repetition(rep) => {
            let count = if rep.max.is_none() && rep.min == 1 { 3 } else { rep.min };
            for _ in 0..count {
                emit(&rep.sub, s, budget)?
            }
        }
    }
    Some(())
}

#[cfg(test)]
mod tests {
    use super::super::Rule;
    #[test]
    fn example_is_checked_by_the_same_matcher_and_manual_input_wins() {
        let rule = Rule {
            pattern: r"build=\d+".into(),
            replacement: String::new(),
        };
        assert_eq!(
            rule.preview(None).unwrap(),
            ("build=172 Other diff text".into(), "[…] Other diff text".into())
        );
        assert_eq!(rule.preview(Some("custom build=99".into())).unwrap().1, "custom […]");
        assert_eq!(rule.preview(Some(String::new())).unwrap().0, "");
        for pattern in [r"^job=[A-Z]{2}$", r"id=\d{2,4}", r"file=(foo|bar)"] {
            let rule = Rule {
                pattern: pattern.into(),
                replacement: "masked".into(),
            };
            assert!(rule.preview(None).unwrap().1.contains("masked"));
        }
        let rule = Rule {
            pattern: r"\b".into(),
            replacement: String::new(),
        };
        assert!(rule.preview(None).is_err());
    }
}
